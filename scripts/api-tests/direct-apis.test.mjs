import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { setTestEnv } from './helpers.mjs';

const require = createRequire(import.meta.url);
const build = process.env.ANYSTL_TEST_BUILD;
const { httpRequest } = require(path.join(build, 'scrapers/common.js'));
const { searchMakerWorldApi } = require(path.join(build, 'scrapers/makerworld.js'));
const { searchThangsApi } = require(path.join(build, 'scrapers/thangs.js'));
const { searchPinshape } = require(path.join(build, 'scrapers/pinshape.js'));
const { parseYeggiHtml, searchYeggiHttp } = require(path.join(build, 'scrapers/yeggi.js'));

test('searchMakerWorldApi fetches direct JSON and maps formats, CC license, and AI flag', async () => {
  const realFetch = global.fetch;
  global.fetch = async (url) => {
    assert.match(String(url), /makerworld\.com\/api\/v1\/search-service\/select\/design2/);
    return new Response(JSON.stringify({
      total: 1,
      hits: [{
        id: 40146,
        title: 'Benchy Bambu Pla Basic',
        slug: 'benchy-bambu-pla-basic',
        cover: 'https://makerworld.bblmw.com/cover.jpg',
        likeCount: 14766,
        downloadCount: 478963,
        license: 'BY-ND',
        isAIGC: false,
        designExtension: { model_files: [{ modelType: '3mf', modelName: 'benchy.3mf' }] },
      }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const models = await searchMakerWorldApi('benchy', 1);
    assert.equal(models.length, 1);
    assert.equal(models[0].url, 'https://makerworld.com/en/models/40146');
    assert.equal(models[0].license, 'CC BY-ND');
    assert.deepEqual(models[0].formats, ['3MF']);
    assert.equal(models[0].isAI, false);
  } finally {
    global.fetch = realFetch;
  }
});

test('searchMakerWorldApi returns null on 403 so Playwright fallback runs', async () => {
  const realFetch = global.fetch;
  global.fetch = async () => new Response('blocked', { status: 403 });
  try {
    assert.equal(await searchMakerWorldApi('benchy', 1), null);
  } finally {
    global.fetch = realFetch;
  }
});

test('searchThangsApi fetches direct v3 JSON and maps likes, downloads, formats and membership price', async () => {
  const realFetch = global.fetch;
  global.fetch = async (url) => {
    const u = new URL(String(url));
    assert.equal(u.pathname, '/api/models/v3/search-by-text');
    assert.equal(u.searchParams.get('searchTerm'), 'benchy');
    assert.equal(u.searchParams.get('page'), '1'); // 0-indexed page 2
    return new Response(JSON.stringify({
      results: [
        {
          modelId: '56337',
          modelTitle: 'Benchy Legacy',
          modelPageUrl: 'https://thangs.com/m/56337',
          thumbnailUrl: 'https://storage.googleapis.com/thangs/benchy.png',
          nLikes: 430,
          nDownloads: 9130,
          fileTypes: ['stl', '3mf'],
          plans: [],
        },
        {
          modelId: '99999',
          name: 'Pro Dragon',
          plans: [{ id: 1 }],
          fileTypes: ['stl'],
        },
      ],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const models = await searchThangsApi('benchy', 2);
    assert.equal(models.length, 2);
    assert.equal(models[0].title, 'Benchy Legacy');
    assert.equal(models[0].likes, 430);
    assert.equal(models[0].downloads, 9130);
    assert.deepEqual(models[0].formats, ['STL', '3MF']);
    assert.equal(models[0].price, undefined);

    assert.equal(models[1].url, 'https://thangs.com/m/99999');
    assert.equal(models[1].price, 'Members');
  } finally {
    global.fetch = realFetch;
  }
});

test('httpRequest retries via curl on 403/503/202 WAF responses when enabled', async (t) => {
  setTestEnv(t, 'ANYSTL_DISABLE_CURL_FALLBACK', undefined);
  let sawCurlRequest = false;
  const server = http.createServer((req, res) => {
    sawCurlRequest = true;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, acceptEncoding: req.headers['accept-encoding'] || '' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  const { port } = server.address();

  const realFetch = global.fetch;
  global.fetch = async () => new Response('waf challenge', { status: 202 });
  try {
    const resp = await httpRequest(`http://127.0.0.1:${port}/test`);
    assert.equal(sawCurlRequest, true);
    assert.equal(resp.status, 200);
    const parsed = JSON.parse(resp.body.toString('utf8'));
    assert.equal(parsed.ok, true);
    assert.match(parsed.acceptEncoding, /gzip|deflate|br/i);
  } finally {
    global.fetch = realFetch;
  }
});

test('Pinshape extracts images regardless of attribute order and keeps results if trailing pages fail', async (t) => {
  const htmlPage1 = `
    <div class="card card-item">
      <a href="/items/1234-cool-vase">
        <img class="card-img-top lazy" data-src="//cdn.pinshape.com/vase.jpg" />
      </a>
      <h5 class="card-title">Cool Vase &amp; Pot</h5>
      <span class="likes-count">1.2k</span>
      <i class="bi-download"></i> 450
    </div>
  `;
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (String(url).includes('page=1')) return new Response(htmlPage1, { status: 200 });
    return new Response('server error', { status: 500 });
  });
  const results = await searchPinshape('vase', 1);
  assert.equal(results.length, 1);
  assert.equal(results[0].title, 'Cool Vase & Pot');
  assert.equal(results[0].thumbnail, 'https://cdn.pinshape.com/vase.jpg');
  assert.equal(results[0].likes, 1200);
  assert.equal(results[0].downloads, 450);
});

test('searchYeggiHttp parses HTML cards, extracts Free/Paid prices, skips covered sites, and returns null on challenge', async (t) => {
  const html = `
    <link rel="stylesheet" href="/yeggi.css">
    <div class="item_1_A">
      <a href="/goto/abc123">
        <div class="item_2"><img src="https://img1.yeggi.com/vase1.jpg">
        <div class="img-overlay">Download: <i>free</i><br>Website: <i>Cults</i></div></div>
      </a>
      <div class="item_3_B_2" id="1_txt"><span class="txt_tag_changer_1">Tags</span> Spiral &amp; Vase</div>
    </div>
    <div class="item_1_A">
      <a href="/goto/def456">
        <div class="item_2"><img src="https://img1.yeggi.com/vase2.jpg">
        <div class="img-overlay">Download: <i>for sale</i><br>Website: <i>Gambody</i></div></div>
      </a>
      <div class="item_3_B_2" id="2_txt"><span class="txt_tag_changer_1">Tags</span> Paid Dragon</div>
    </div>
    <div class="item_1_A">
      <a href="/goto/skip1">
        <div class="item_2"><img src="https://img1.yeggi.com/skip.jpg">
        <div class="img-overlay">Download: <i>free</i><br>Website: <i>Printables</i></div></div>
      </a>
      <div class="item_3_B_2" id="3_txt"><span class="txt_tag_changer_1">Tags</span> Covered Model</div>
    </div>
  `;
  t.mock.method(globalThis, 'fetch', async () => new Response(html, { status: 200 }));
  const results = await searchYeggiHttp('vase', 1);
  assert.equal(results.length, 2);
  assert.equal(results[0].title, 'Spiral & Vase');
  assert.equal(results[0].via, 'Cults3D');
  assert.equal(results[0].price, 'Free');
  assert.equal(results[1].title, 'Paid Dragon');
  assert.equal(results[1].via, 'Gambody');
  assert.equal(results[1].price, 'Paid');

  assert.equal(parseYeggiHtml('<title>Welcome to yeggi!</title><script>window._cf_chl_opt={};</script>'), null);
});
