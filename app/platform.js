// Stand-ins for the Claude page services, so the same practice page runs as its own website:
//  - "db": progress stored in Supabase (marks, tips), refreshed every few seconds
//  - "dictation": hold-to-talk recording sent to the app's speech-to-text function (ElevenLabs)
(function () {
  var BASE = 'https://eavvkddlyliqddndcrzz.supabase.co';
  var KEY = 'sb_publishable_Pg1_Ly8nBoQcHL19wBOtSQ_q3WwBbnI'; // publishable key: safe to ship, access is limited by table rules
  var H = { apikey: KEY, 'Content-Type': 'application/json' };

  function rest(path, opts) {
    opts = opts || {};
    var h = Object.assign({}, H, opts.headers || {});
    return fetch(BASE + '/rest/v1/' + path, Object.assign({}, opts, { headers: h })).then(function (r) {
      if (!r.ok) throw { code: r.status >= 500 || r.status === 0 ? 'unavailable' : 'invalid_argument', message: 'HTTP ' + r.status };
      if (r.status === 201 || r.status === 204) return null;
      return r.json();
    }, function () { throw { code: 'unavailable', message: 'offline' }; });
  }
  function snap(rows) {
    return { docs: rows.map(function (r) { return { id: r.id, exists: true, data: function () { return r; } }; }),
      size: rows.length, empty: !rows.length, metadata: { fromCache: false, hasPendingWrites: false }, docChanges: function () { return []; } };
  }
  // poll every 8 s; deliver only when something changed
  function poll(fetcher, next) {
    var stop = false, last = null;
    function go() {
      if (stop) return;
      fetcher().then(function (rows) { var s = JSON.stringify(rows); if (s !== last) { last = s; next(rows); } })
        .catch(function () {}).then(function () { if (!stop) setTimeout(go, 8000); });
    }
    go();
    return function () { stop = true; };
  }
  function collection(name) {
    var filters = [], lim = 1000;
    function url() { return name + '?select=*' + (filters.length ? '&' + filters.join('&') : '') + '&limit=' + lim; }
    var api = {
      where: function (f, op, v) { filters.push(encodeURIComponent(f) + '=eq.' + encodeURIComponent(v)); return api; },
      limit: function (n) { lim = n; return api; },
      get: function () { return rest(url()).then(snap); },
      onSnapshot: function (next) { return poll(function () { return rest(url()); }, function (rows) { next(snap(rows)); }); },
      doc: function (id) {
        return { set: function (data) {
          return rest(name, { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify([Object.assign({}, data, { id: id })]) });
        } };
      }
    };
    return api;
  }
  var db = {
    collection: collection,
    doc: function (path) { // only "meta/tips" is used: the tip log
      return {
        set: function (data) { return rest('tips', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify([{ id: 'log', log: data.log || {} }]) }); },
        onSnapshot: function (next) { return poll(function () { return rest('tips?select=*&id=eq.log'); }, function (rows) {
          next({ exists: rows.length > 0, data: function () { return rows[0]; } }); }); }
      };
    }
  };

  // ---- hold-to-talk: streams the mic to ElevenLabs live speech-to-text so letters
  // appear while they are spoken; also records, so it can fall back to the
  // one-shot transcription if the live link fails
  var hs = { p: [], f: [], s: [] };
  function emit(k, v) { hs[k].forEach(function (h) { try { h(v); } catch (e) {} }); }
  var st = { act: false, rec: null, stream: null, chunks: [], wantStop: false, ac: null, raf: 0, timer: 0, done: null,
             ws: null, q: [], live: '', committed: null, onCommit: null, proc: null };
  function setState(s, reason) { emit('s', reason ? { state: s, reason: reason } : { state: s }); }
  // single-use tokens: keep one ready so pressing the mic starts streaming at once
  var tok = null;
  function freshToken() {
    tok = { at: Date.now(), p: fetch(BASE + '/functions/v1/stt?t=token', { method: 'POST', headers: { apikey: KEY } })
      .then(function (r) { return r.ok ? r.json() : {}; }).then(function (j) { return j.token || ''; }, function () { return ''; }) };
  }
  function takeToken() {
    if (!tok || Date.now() - tok.at > 10 * 60 * 1000) freshToken();
    var p = tok.p; tok = null; setTimeout(freshToken, 500); return p;
  }
  function cleanup() {
    cancelAnimationFrame(st.raf); clearTimeout(st.timer);
    if (st.proc) { try { st.proc.disconnect(); } catch (e) {} }
    if (st.stream) st.stream.getTracks().forEach(function (t) { t.stop(); });
    if (st.ac) { try { st.ac.close(); } catch (e) {} }
    st.stream = null; st.ac = null; st.rec = null; st.proc = null;
  }
  function closeWs() { if (st.ws) { try { st.ws.close(); } catch (e) {} } st.ws = null; st.q = []; }
  function b64(int16) {
    var u8 = new Uint8Array(int16.buffer), bin = '';
    for (var i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    return btoa(bin);
  }
  function sendPcm(int16, commit) {
    var msg = JSON.stringify({ message_type: 'input_audio_chunk', audio_base_64: int16 ? b64(int16) : '', commit: !!commit, sample_rate: 16000 });
    if (st.ws && st.ws.readyState === 1) st.ws.send(msg); else if (st.ws) st.q.push(msg);
  }
  function openLive() {
    st.live = ''; st.committed = null; st.q = [];
    var ws = { readyState: 0, send: function () {}, close: function () { this.dead = true; } };
    st.ws = ws; // placeholder that queues audio until the socket is open
    takeToken().then(function (t) {
      if (!t || st.ws !== ws || ws.dead) { if (st.ws === ws) st.ws = null; return; }
      var real = new WebSocket('wss://api.elevenlabs.io/v1/speech-to-text/realtime?model_id=scribe_v2_realtime&audio_format=pcm_16000&language_code=en&commit_strategy=manual&token=' + encodeURIComponent(t));
      st.ws = real;
      real.onopen = function () { var q = st.q; st.q = []; q.forEach(function (m) { real.send(m); }); };
      real.onmessage = function (ev) {
        var j; try { j = JSON.parse(ev.data); } catch (e) { return; }
        if (j.message_type === 'partial_transcript' && st.act && st.committed === null) { st.live = j.text || ''; emit('p', { text: st.live }); }
        else if (j.message_type === 'committed_transcript') { st.committed = j.text || ''; if (st.onCommit) st.onCommit(); }
      };
      real.onerror = real.onclose = function () { if (st.ws === real) st.ws = null; if (st.onCommit) st.onCommit(); };
    });
  }
  function capture(stream) {
    try {
      if (!st.ac) { var AC = window.AudioContext || window.webkitAudioContext; st.ac = new AC(); }
      if (st.ac.resume) st.ac.resume();
      var src = st.ac.createMediaStreamSource(stream), an = st.ac.createAnalyser(); an.fftSize = 512; src.connect(an);
      // send the mic as 16 kHz 16-bit PCM, about every 0.1 s
      var proc = st.ac.createScriptProcessor(2048, 1, 1), ratio = st.ac.sampleRate / 16000, carry = [], pos = 0;
      proc.onaudioprocess = function (e) {
        if (!st.ws) return;
        var inp = e.inputBuffer.getChannelData(0), out = [];
        for (; pos < inp.length; pos += ratio) { var v = inp[Math.floor(pos)]; v = v < -1 ? -1 : v > 1 ? 1 : v; out.push(v < 0 ? v * 0x8000 : v * 0x7fff); }
        pos -= inp.length; carry = carry.concat(out);
        if (carry.length >= 1600) { sendPcm(Int16Array.from(carry)); carry = []; }
      };
      src.connect(proc); proc.connect(st.ac.destination); st.proc = proc;
      var buf = new Uint8Array(an.fftSize), lastHot = 0;
      (function loop() {
        an.getByteTimeDomainData(buf); var sum = 0;
        for (var i = 0; i < buf.length; i++) { var v = (buf[i] - 128) / 128; sum += v * v; }
        var rms = Math.sqrt(sum / buf.length), now = performance.now();
        if (rms > 0.04 && now - lastHot > 150) { lastHot = now; emit('p', { text: st.live }); } // makes the bars jump
        st.raf = requestAnimationFrame(loop);
      })();
    } catch (e) {}
  }
  function transcribe(blob) {
    var fd = new FormData(), ext = /mp4|m4a|aac/.test(blob.type) ? 'm4a' : /ogg/.test(blob.type) ? 'ogg' : 'webm';
    fd.append('file', blob, 'rec.' + ext);
    return fetch(BASE + '/functions/v1/stt', { method: 'POST', headers: { apikey: KEY }, body: fd })
      .then(function (r) { return r.ok ? r.json() : { text: '' }; }).then(function (j) { return j.text || ''; }, function () { return ''; });
  }
  function liveResult() {
    // ask for the final text of what was streamed; give up after 2.5 s
    return new Promise(function (resolve) {
      if (!st.ws) return resolve(null);
      var t = setTimeout(fin, 2500);
      function fin() { clearTimeout(t); st.onCommit = null; var r = st.committed !== null ? st.committed : (st.live || null); closeWs(); resolve(r); }
      if (st.committed !== null) return fin();
      st.onCommit = fin; sendPcm(null, true);
    });
  }
  var dictation = {
    onPartial: function (h) { hs.p.push(h); return function () {}; },
    onFinal: function (h) { hs.f.push(h); return function () {}; },
    onState: function (h) { hs.s.push(h); return function () {}; },
    active: function () { return st.act; },
    start: function () {
      if (st.act) return Promise.resolve();
      if (!navigator.mediaDevices || !window.MediaRecorder) return Promise.reject({ code: 'unavailable', message: 'no recorder' });
      st.act = true; st.wantStop = false; st.chunks = []; setState('starting'); openLive();
      // iPhone only lets audio start during the tap itself, so make the audio engine now
      try { var AC0 = window.AudioContext || window.webkitAudioContext; st.ac = new AC0(); if (st.ac.resume) st.ac.resume(); } catch (e) { st.ac = null; }
      return navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }).then(function (stream) {
        st.stream = stream;
        var mt = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm'].filter(function (m) { return MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(m); })[0];
        st.rec = mt ? new MediaRecorder(stream, { mimeType: mt }) : new MediaRecorder(stream);
        st.rec.ondataavailable = function (e) { if (e.data && e.data.size) st.chunks.push(e.data); };
        st.rec.start(250); capture(stream); setState('listening');
        st.timer = setTimeout(function () { dictation.stop(); }, 20000); // never listen longer than 20 s
        if (st.wantStop) return dictation.stop();
      }, function () { st.act = false; closeWs(); cleanup(); setState('idle', 'not_granted'); throw { code: 'not_granted', message: 'microphone blocked' }; });
    },
    stop: function () {
      if (!st.act) return Promise.resolve();
      if (!st.rec) { st.wantStop = true; return Promise.resolve(); }
      if (st.done) return st.done;
      st.done = new Promise(function (resolve) {
        var rec = st.rec, type = rec.mimeType || 'audio/mp4';
        function finish(text) { emit('f', { text: text }); st.act = false; st.done = null; st.live = ''; setState('idle', 'stopped'); resolve(); }
        rec.onstop = function () {
          var blob = new Blob(st.chunks, { type: type }); cleanup(); setState('finishing');
          liveResult().then(function (text) {
            if (text !== null) return finish(text);
            (blob.size > 800 ? transcribe(blob) : Promise.resolve('')).then(finish);
          });
        };
        try { rec.stop(); } catch (e) { cleanup(); closeWs(); st.act = false; st.done = null; setState('idle', 'stopped'); resolve(); }
      });
      return st.done;
    }
  };
  setTimeout(freshToken, 1500);
  window.claude = { use: function (name) { return Promise.resolve(name === 'db' ? db : name === 'dictation' ? dictation : null); } };
})();
