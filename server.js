const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const PORT = 5000;
const INDEX_FILE = path.join(__dirname, 'index.html');
const PYTHON_EXE = 'D:\\musicdl-web\\python\\python.exe';
const SEARCH_SCRIPT = path.join(__dirname, 'kuwo_search.py');

// In-memory cache so repeated searches return instantly (30 min TTL)
const searchCache = new Map();
const CACHE_TTL_MS = 30 * 60 * 1000;

function handleSearch(q, res) {
  const key = q.toLowerCase();
  const cached = searchCache.get(key);
  if (cached && Date.now() - cached.time < CACHE_TTL_MS) {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-cache'
    });
    res.end(cached.json);
    return;
  }

  execFile(
    PYTHON_EXE,
    [SEARCH_SCRIPT, q],
    { timeout: 35000, maxBuffer: 5 * 1024 * 1024, windowsHide: true },
    (err, stdout) => {
      if (err) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ results: [], error: err.message }));
        return;
      }
      const trimmed = (stdout || '').trim();
      const idx = trimmed.indexOf('{');
      const jsonStr = idx >= 0 ? trimmed.slice(idx) : '{"results":[]}';
      if (jsonStr.includes('"id":')) {
        searchCache.set(key, { time: Date.now(), json: jsonStr });
      }
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-cache'
      });
      res.end(jsonStr);
    }
  );
}

function proxyAudio(targetUrl, req, res, redirectsLeft = 3) {
  let parsed;
  try {
    parsed = new URL(targetUrl);
  } catch (e) {
    res.writeHead(400);
    res.end('invalid url');
    return;
  }
  const mod = parsed.protocol === 'https:' ? https : http;
  const headers = {
    'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15',
  };
  if (req.headers.range) headers['Range'] = req.headers.range;

  const proxyReq = mod.get(targetUrl, { headers, timeout: 600000 }, (proxyRes) => {
    if ([301, 302, 303, 307, 308].includes(proxyRes.statusCode) && proxyRes.headers.location && redirectsLeft > 0) {
      const nextUrl = new URL(proxyRes.headers.location, targetUrl).toString();
      proxyRes.resume();
      proxyAudio(nextUrl, req, res, redirectsLeft - 1);
      return;
    }
    const outHeaders = {
      'Content-Type': proxyRes.headers['content-type'] || 'audio/mpeg',
      'Cache-Control': 'public, max-age=86400',
      'Accept-Ranges': 'bytes'
    };
    if (proxyRes.headers['content-length']) outHeaders['Content-Length'] = proxyRes.headers['content-length'];
    if (proxyRes.headers['content-range']) outHeaders['Content-Range'] = proxyRes.headers['content-range'];
    res.writeHead(proxyRes.statusCode || 200, outHeaders);
    proxyRes.pipe(res);
  });

  proxyReq.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(502);
      res.end('audio proxy error');
    }
  });
  proxyReq.on('timeout', () => {
    proxyReq.destroy();
    if (!res.headersSent) {
      res.writeHead(504);
      res.end('audio proxy timeout');
    }
  });
}

function fetchNeteaseLyric(title, artist, cb) {
  const q = encodeURIComponent(`${title} ${artist}`.trim());
  const searchUrl = `https://music.163.com/api/search/get?s=${q}&type=1&limit=3`;
  https.get(searchUrl, { headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://music.163.com/' }, timeout: 8000 }, (sres) => {
    let body = '';
    sres.on('data', (c) => body += c);
    sres.on('end', () => {
      try {
        const data = JSON.parse(body);
        const songs = (data && data.result && data.result.songs) || [];
        if (!songs.length) return cb({ synced: '', plain: '' });
        const songId = songs[0].id;
        const lyricUrl = `https://music.163.com/api/song/lyric?id=${songId}&lv=-1&tv=-1`;
        https.get(lyricUrl, { headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://music.163.com/' }, timeout: 8000 }, (lres) => {
          let lbody = '';
          lres.on('data', (c) => lbody += c);
          lres.on('end', () => {
            try {
              const ldata = JSON.parse(lbody);
              const lrc = (ldata && ldata.lrc && ldata.lrc.lyric) || '';
              cb({ synced: lrc, plain: '' });
            } catch (e) { cb({ synced: '', plain: '' }); }
          });
        }).on('error', () => cb({ synced: '', plain: '' }));
      } catch (e) { cb({ synced: '', plain: '' }); }
    });
  }).on('error', () => cb({ synced: '', plain: '' }));
}

function handleRequest(req, res) {
  const reqUrl = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (reqUrl.pathname === '/api/search') {
    const q = (reqUrl.searchParams.get('q') || '').trim();
    if (!q) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ results: [] }));
      return;
    }
    handleSearch(q, res);
    return;
  }

  if (reqUrl.pathname === '/api/audio') {
    const target = (reqUrl.searchParams.get('url') || '').trim();
    if (!target || (!target.startsWith('http://') && !target.startsWith('https://'))) {
      res.writeHead(400);
      res.end('missing url');
      return;
    }
    proxyAudio(target, req, res);
    return;
  }

  if (reqUrl.pathname === '/api/lyric') {
    const title = (reqUrl.searchParams.get('title') || '').trim();
    const artist = (reqUrl.searchParams.get('artist') || '').trim();
    if (!title) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ synced: '', plain: '' }));
      return;
    }
    const hasChinese = /[\u4e00-\u9fa5]/.test(title + artist);
    const sendLyric = (obj) => {
      const hasLyric = Boolean(obj && (obj.synced || obj.plain));
      if (!res.headersSent) {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': hasLyric ? 'public, max-age=86400' : 'no-cache'
        });
        res.end(JSON.stringify(obj || { synced: '', plain: '' }));
      }
    };

    const tryLrclib = () => {
      const q = encodeURIComponent(`${title} ${artist}`.trim());
      const apiUrl = `https://lrclib.net/api/search?q=${q}`;
      const r = https.get(apiUrl, { headers: { 'User-Agent': 'NuclearMobile/1.0' }, timeout: 8000 }, (lres) => {
        let body = '';
        lres.on('data', (c) => body += c);
        lres.on('end', () => {
          try {
            const list = JSON.parse(body);
            const first = Array.isArray(list) ? (list.find(x => x.syncedLyrics) || list[0]) : null;
            if (first && (first.syncedLyrics || first.plainLyrics)) {
              sendLyric({ synced: first.syncedLyrics || '', plain: first.plainLyrics || '' });
            } else {
              fetchNeteaseLyric(title, artist, sendLyric);
            }
          } catch (e) {
            fetchNeteaseLyric(title, artist, sendLyric);
          }
        });
      });
      r.on('error', () => fetchNeteaseLyric(title, artist, sendLyric));
      r.on('timeout', () => { r.destroy(); fetchNeteaseLyric(title, artist, sendLyric); });
    };

    if (hasChinese) {
      fetchNeteaseLyric(title, artist, (ne) => {
        if (ne && (ne.synced || ne.plain)) sendLyric(ne);
        else tryLrclib();
      });
    } else {
      tryLrclib();
    }
    return;
  }

  if (reqUrl.pathname === '/apple-touch-icon.jpg' || reqUrl.pathname === '/apple-touch-icon.png') {
    const iconFile = path.join(__dirname, 'apple-touch-icon.jpg');
    fs.readFile(iconFile, (err, data) => {
      if (err) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Cache-Control': 'public, max-age=86400'
      });
      res.end(data);
    });
    return;
  }

  fs.readFile(INDEX_FILE, (err, data) => {
    if (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('服务器读取页面失败');
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'public, max-age=300'
    });
    res.end(data);
  });
}

const server = http.createServer(handleRequest);
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Nuclear Mobile Web running at http://127.0.0.1:${PORT}`);
});
