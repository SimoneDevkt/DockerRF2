import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildGeoXml, layoutGeo, pluginInstalled, prepareTrackGeo, TrackGeoCache, GEO_FILE } from '../src/trackgeo.js';

let root;
before(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'rf2geo-')); });
after(() => fs.rm(root, { recursive: true, force: true }));

test('layoutGeo keeps the layouts with valid coordinates and their names', () => {
  assert.deepEqual(layoutGeo([
    { id: 'BRIANZA1966', TrackName: '1966 Brianza', EventName: '1966 Brianza', Latitude: '45.61', Longitude: '9.28', Altitude: '188.0' },
    { id: 'NOLON', TrackName: 'x', Latitude: '45' },
    { id: 'ZERO', TrackName: 'z', Latitude: '0', Longitude: '0' },
    { id: 'BAD', TrackName: 'b', Latitude: '91', Longitude: '9' },
    { id: 'TXT', TrackName: 't', Latitude: 'north', Longitude: '9' },
  ]), [{ names: ['1966 Brianza', 'BRIANZA1966'], lat: 45.61, lon: 9.28, alt: 188 }]);
  assert.deepEqual(layoutGeo(undefined), []);
});

test('buildGeoXml writes one rF2GeoData entry per name, escaped', () => {
  const xml = buildGeoXml([{ name: 'T', version: '1', layouts: [{ names: ['A & B', 'AB_GP'], lat: 1.5, lon: -2 }] }]);
  assert.match(xml, /<rF2TrackData Name="A &amp; B">\r\n {6}<Latitude>1.5<\/Latitude>\r\n {6}<Longitude>-2<\/Longitude>\r\n {4}<\/rF2TrackData>/);
  assert.match(xml, /Name="AB_GP"/);
  assert.doesNotMatch(xml, /Altitude/);
});

test('prepareTrackGeo: only with the plugin installed, extracts once per track version', async () => {
  const install = path.join(root, 'install');
  const config = { serverMod: { tracks: [{ name: 'Brianza_1966' }, { name: 'NoGeo' }, { name: 'Missing' }] } };
  const components = [
    { kind: 'track', name: 'Brianza_1966', version: '2.04' },
    { kind: 'track', name: 'Brianza_1966', version: '1.0' },
    { kind: 'track', name: 'NoGeo', version: '1.0' },
    { kind: 'track', name: 'Other', version: '3.0' },
    { kind: 'vehicle', name: 'Car', version: '1.0' },
  ];
  const reads = [];
  const read = async (dir, c) => {
    reads.push(`${c.name}@${c.version}`);
    if (c.name === 'NoGeo') return { layouts: [{ id: 'NG', TrackName: 'No Geo' }] };
    return { layouts: [{ id: `${c.name.toUpperCase()}`, TrackName: `${c.name} layout`, Latitude: c.name === 'Other' ? '10' : '45.61', Longitude: '9.28' }] };
  };
  const list = async () => components;
  const cache = new TrackGeoCache(path.join(root, 'data'));

  assert.equal(await pluginInstalled(install), null);
  assert.equal(await prepareTrackGeo(install, config, cache, { list, read }), null);
  assert.deepEqual(reads, []);

  await fs.mkdir(path.join(install, 'Bin64', 'Plugins'), { recursive: true });
  await fs.writeFile(path.join(install, 'Bin64', 'Plugins', 'RF2LIVEWEATHER.DLL'), 'x');
  const r = await prepareTrackGeo(install, config, cache, { list, read });
  assert.deepEqual(reads, ['Brianza_1966@2.04', 'NoGeo@1.0']);           // newest version, only the mod's tracks
  assert.deepEqual(r.tracks.map(t => t.version), ['2.04']);
  assert.deepEqual(r.missing, ['NoGeo', 'Missing']);
  assert.equal(r.written, true);
  const xml = await fs.readFile(path.join(install, 'Bin64', 'Plugins', GEO_FILE), 'utf8');
  assert.match(xml, /Name="Brianza_1966 layout"[\s\S]*45.61/);
  assert.doesNotMatch(xml, /Other/);

  // second start: from the cache, file unchanged
  const r2 = await prepareTrackGeo(install, config, new TrackGeoCache(path.join(root, 'data')), { list, read });
  assert.deepEqual(reads, ['Brianza_1966@2.04', 'NoGeo@1.0']);
  assert.equal(r2.written, false);

  // another server on the same installation runs another track: both stay in the file
  await prepareTrackGeo(install, { serverMod: { tracks: [{ name: 'Other' }] } }, cache, { list, read });
  const both = await fs.readFile(path.join(install, 'Bin64', 'Plugins', GEO_FILE), 'utf8');
  assert.match(both, /Brianza_1966 layout/);
  assert.match(both, /Other layout/);
});
