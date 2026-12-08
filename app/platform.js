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

  // ---- hold-to-talk: record while the button is held, then send to speech-to-text
  var hs = { p: [], f: [], s: [] };
  function emit(k, v) { hs[k].forEach(function (h) { try { h(v); } catch (e) {} }); }
  var st = { act: false, rec: null, stream: null, chunks: [], wantStop: false, ac: null, raf: 0, timer: 0, done: null };
  function setState(s, reason) { emit('s', reason ? { state: s, reason: reason } : { state: s }); }
  function cleanup() {
    cancelAnimationFrame(st.raf); clearTimeout(st.timer);
    if (st.stream) st.stream.getTracks().forEach(function (t) { t.stop(); });
    if (st.ac) { try { st.ac.close(); } catch (e) {} }
    st.stream = null; st.ac = null; st.rec = null;
  }
  function meter(stream) {
    try {
      var AC = window.AudioContext || window.webkitAudioContext; st.ac = new AC();
      var an = st.ac.createAnalyser(); an.fftSize = 512; st.ac.createMediaStreamSource(stream).connect(an);
      var buf = new Uint8Array(an.fftSize), lastHot = 0;
      (function loop() {
        an.getByteTimeDomainData(buf); var sum = 0;
        for (var i = 0; i < buf.length; i++) { var v = (buf[i] - 128) / 128; sum += v * v; }
        var rms = Math.sqrt(sum / buf.length), now = performance.now();
        if (rms > 0.04 && now - lastHot > 150) { lastHot = now; emit('p', { text: '' }); } // makes the bars jump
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
  var dictation = {
    onPartial: function (h) { hs.p.push(h); return function () {}; },
    onFinal: function (h) { hs.f.push(h); return function () {}; },
    onState: function (h) { hs.s.push(h); return function () {}; },
    active: function () { return st.act; },
    start: function () {
      if (st.act) return Promise.resolve();
      if (!navigator.mediaDevices || !window.MediaRecorder) return Promise.reject({ code: 'unavailable', message: 'no recorder' });
      st.act = true; st.wantStop = false; st.chunks = []; setState('starting');
      return navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
        st.stream = stream;
        var mt = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm'].filter(function (m) { return MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(m); })[0];
        st.rec = mt ? new MediaRecorder(stream, { mimeType: mt }) : new MediaRecorder(stream);
        st.rec.ondataavailable = function (e) { if (e.data && e.data.size) st.chunks.push(e.data); };
        st.rec.start(250); meter(stream); setState('listening');
        st.timer = setTimeout(function () { dictation.stop(); }, 12000); // never record longer than 12 s
        if (st.wantStop) return dictation.stop();
      }, function () { st.act = false; cleanup(); setState('idle', 'not_granted'); throw { code: 'not_granted', message: 'microphone blocked' }; });
    },
    stop: function () {
      if (!st.act) return Promise.resolve();
      if (!st.rec) { st.wantStop = true; return Promise.resolve(); }
      if (st.done) return st.done;
      st.done = new Promise(function (resolve) {
        var rec = st.rec, type = rec.mimeType || 'audio/mp4';
        rec.onstop = function () {
          var blob = new Blob(st.chunks, { type: type }); cleanup(); setState('finishing');
          (blob.size > 800 ? transcribe(blob) : Promise.resolve('')).then(function (text) {
            emit('f', { text: text }); st.act = false; st.done = null; setState('idle', 'stopped'); resolve();
          });
        };
        try { rec.stop(); } catch (e) { cleanup(); st.act = false; st.done = null; setState('idle', 'stopped'); resolve(); }
      });
      return st.done;
    }
  };
  window.claude = { use: function (name) { return Promise.resolve(name === 'db' ? db : name === 'dictation' ? dictation : null); } };
})();
