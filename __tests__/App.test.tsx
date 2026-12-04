/**
 * @format
 */

import React from 'react';
import { Alert, Linking, PermissionsAndroid, Platform } from 'react-native';
import ReactTestRenderer from 'react-test-renderer';
import AsyncStorage from '@react-native-async-storage/async-storage';
import Geolocation from 'react-native-geolocation-service';
import App, {
  Location,
  STORAGE_KEY,
  buildMapsUrl,
  HISTORY_KEY,
  SETTINGS_KEY,
  addToHistory,
  distanceMeters,
  formatSpotTime,
  isReachable,
  loadLocation,
  lookupAddress,
  requestLocationPermissions,
  resetGeocoderRateLimit,
} from '../App';

const mockGeo = Geolocation as unknown as {
  getCurrentPosition: jest.Mock;
  requestAuthorization: jest.Mock;
};

const spot = {
  latitude: 1.5,
  longitude: 2.5,
  time: '10:00:00',
  date: 'Mon Jan 01 2024',
  floor: null,
  parkingNo: null,
  address: 'Somewhere',
  savedAt: null,
  accuracy: null,
};

beforeEach(async () => {
  await AsyncStorage.clear();
  jest.restoreAllMocks();
  mockGeo.getCurrentPosition.mockReset();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  (Platform as {OS: string}).OS = 'android';
  resetGeocoderRateLimit();
});

const grantAndroid = (fine: string, coarse: string = fine) =>
  jest.spyOn(PermissionsAndroid, 'requestMultiple').mockResolvedValue({
    'android.permission.ACCESS_FINE_LOCATION': fine,
    'android.permission.ACCESS_COARSE_LOCATION': coarse,
  } as never);

test('renders correctly', async () => {
  await ReactTestRenderer.act(() => {
    ReactTestRenderer.create(<App />);
  });
});

describe('loadLocation', () => {
  test('returns null when nothing is stored', async () => {
    expect(await loadLocation()).toBeNull();
  });
  test('returns null on corrupt JSON instead of throwing', async () => {
    await AsyncStorage.setItem(STORAGE_KEY, '{not json');
    expect(await loadLocation()).toBeNull();
  });
  test('rejects data without numeric coordinates', async () => {
    await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify({ foo: 1 }));
    expect(await loadLocation()).toBeNull();
  });
  test('old data without savedAt/accuracy loads with nulls', async () => {
    const old: Partial<typeof spot> = { ...spot };
    delete old.savedAt;
    delete old.accuracy;
    await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(old));
    expect(await loadLocation()).toEqual(spot);
  });
  test('round-trips a valid spot', async () => {
    await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(spot));
    expect(await loadLocation()).toEqual(spot);
  });
});

describe('requestLocationPermissions', () => {
  test('android granted', async () => {
    grantAndroid('granted');
    expect(await requestLocationPermissions()).toBe(true);
  });
  test('android approximate-only (coarse) is accepted', async () => {
    grantAndroid('denied', 'granted');
    expect(await requestLocationPermissions()).toBe(true);
  });
  test('android denied shows title + message alert', async () => {
    grantAndroid('denied');
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    expect(await requestLocationPermissions()).toBe(false);
    expect(alert).toHaveBeenCalledWith(expect.any(String), expect.any(String));
  });
  test('android never_ask_again offers Open Settings', async () => {
    grantAndroid('never_ask_again');
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    const openSettings = jest.spyOn(Linking, 'openSettings').mockResolvedValue();
    expect(await requestLocationPermissions()).toBe(false);
    const buttons = alert.mock.calls[0][2]!;
    buttons.find(b => b.text === 'Open Settings')!.onPress!();
    expect(openSettings).toHaveBeenCalled();
  });
  test('ios uses requestAuthorization', async () => {
    (Platform as {OS: string}).OS = 'ios';
    mockGeo.requestAuthorization.mockResolvedValueOnce('granted');
    expect(await requestLocationPermissions()).toBe(true);
    expect(mockGeo.requestAuthorization).toHaveBeenCalledWith('whenInUse');
  });
  test('ios denied returns false with alert', async () => {
    (Platform as {OS: string}).OS = 'ios';
    mockGeo.requestAuthorization.mockResolvedValueOnce('denied');
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    expect(await requestLocationPermissions()).toBe(false);
    expect(alert).toHaveBeenCalled();
  });
});

describe('lookupAddress', () => {
  test('sends identifying User-Agent and returns display_name', async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ display_name: '1 Main St' }),
    });
    (globalThis as {fetch: unknown}).fetch = fetchMock;
    expect(await lookupAddress(1, 2)).toEqual({ status: 'found', address: '1 Main St' });
    const init = fetchMock.mock.calls[0][1];
    expect(init.headers['User-Agent']).toMatch(/ParkingFinder/);
    expect(init.signal).toBeDefined();
  });
  test('distinguishes HTTP error, no result and no connection', async () => {
    (globalThis as {fetch: unknown}).fetch = jest.fn().mockResolvedValue({ ok: false });
    expect(await lookupAddress(1, 2)).toEqual({ status: 'failed' });
    resetGeocoderRateLimit();
    (globalThis as {fetch: unknown}).fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ error: 'x' }) });
    expect(await lookupAddress(1, 2)).toEqual({ status: 'none' });
    resetGeocoderRateLimit();
    (globalThis as {fetch: unknown}).fetch = jest.fn().mockRejectedValue(new TypeError('Network request failed'));
    expect(await lookupAddress(1, 2)).toEqual({ status: 'offline' });
  });
  test('overlapping requests are still spaced apart', async () => {
    const times: number[] = [];
    (globalThis as {fetch: unknown}).fetch = jest.fn(async () => { times.push(Date.now()); return { ok: true, json: async () => ({}) }; });
    await Promise.all([lookupAddress(1, 2), lookupAddress(3, 4)]);
    expect(times).toHaveLength(2);
    expect(Math.abs(times[1] - times[0])).toBeGreaterThanOrEqual(1000);
  });
  test('keeps at least ~1 s between requests (Nominatim policy)', async () => {
    (globalThis as {fetch: unknown}).fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
    await lookupAddress(1, 2);
    const t0 = Date.now();
    await lookupAddress(1, 2);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1000);
  });
});

test('isReachable: any HTTP answer is reachable, a network error is not', async () => {
  (globalThis as {fetch: unknown}).fetch = jest.fn().mockResolvedValue({ ok: false, status: 401 });
  expect(await isReachable('https://x')).toBe(true);
  (globalThis as {fetch: unknown}).fetch = jest.fn().mockRejectedValue(new TypeError('Network request failed'));
  expect(await isReachable('https://x')).toBe(false);
});

test('distanceMeters', () => {
  expect(distanceMeters({ latitude: 0, longitude: 0 }, { latitude: 0, longitude: 0 })).toBe(0);
  // 0.0001 deg latitude is about 11 m
  expect(distanceMeters({ latitude: 25, longitude: 55 }, { latitude: 25.0001, longitude: 55 })).toBeCloseTo(11.1, 0);
});

test('formatSpotTime follows clock settings and falls back to stored text', () => {
  const at = new Date(2026, 0, 1, 15, 4, 9).getTime();
  const loc = { ...spot, savedAt: at };
  expect(formatSpotTime(loc, { clock24: true, showSeconds: true })).toMatch(/15:04:09/);
  expect(formatSpotTime(loc, { clock24: true, showSeconds: false })).not.toMatch(/:09/);
  expect(formatSpotTime(loc, { clock24: false, showSeconds: false })).toMatch(/3:04/);
  expect(formatSpotTime({ ...spot, savedAt: null }, { clock24: true, showSeconds: false })).toBe(spot.time);
});

test('addToHistory dedupes, sorts newest first and caps at 20', () => {
  const mk = (n: number): Location => ({ ...spot, latitude: n, savedAt: n });
  let h: Location[] = [mk(1), mk(3)];
  h = addToHistory(h, mk(2));
  expect(h.map(x => x.savedAt)).toEqual([3, 2, 1]);
  expect(addToHistory(h, mk(2))).toHaveLength(3);
  let big: Location[] = [];
  for (let i = 0; i < 25; i++) big = addToHistory(big, mk(i));
  expect(big).toHaveLength(20);
  expect(big[0].savedAt).toBe(24);
});

test('buildMapsUrl is platform appropriate', () => {
  expect(buildMapsUrl(1, 2, 'default', 'android')).toMatch(/^geo:1,2/);
  expect(buildMapsUrl(1, 2, 'default', 'ios')).toMatch(/^http:\/\/maps\.apple\.com\/\?ll=1,2/);
  expect(buildMapsUrl(1, 2, 'google')).toBe('https://www.google.com/maps/dir/?api=1&destination=1,2&travelmode=walking');
  expect(buildMapsUrl(1, 2, 'waze')).toBe('https://waze.com/ul?ll=1,2&navigate=yes');
});

describe('App flows', () => {
  const press = (root: ReactTestRenderer.ReactTestRenderer, label: string) =>
    ReactTestRenderer.act(async () => {
      root.root
        .findAll(n => n.props.accessibilityLabel === label && typeof n.props.onPress === 'function')[0]
        .props.onPress();
    });

  test('save persists, undo restores and persists the previous spot', async () => {
    grantAndroid('granted');
    (globalThis as {fetch: unknown}).fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ display_name: 'Addr' }),
    });
    await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(spot));
    mockGeo.getCurrentPosition.mockImplementation((ok: Function) =>
      ok({ coords: { latitude: 9, longitude: 8 } }),
    );
    let root!: ReactTestRenderer.ReactTestRenderer;
    await ReactTestRenderer.act(async () => {
      root = ReactTestRenderer.create(<App />);
    });
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    await press(root, 'Save location');
    expect(alert).not.toHaveBeenCalled(); // no replace prompt
    expect(JSON.parse((await AsyncStorage.getItem(HISTORY_KEY))!)[0].latitude).toBe(1.5);
    let stored = JSON.parse((await AsyncStorage.getItem(STORAGE_KEY))!);
    expect(stored.latitude).toBe(9);
    // address is filled in by the background lookup
    await ReactTestRenderer.act(async () => { await new Promise<void>(r => setTimeout(r, 10)); });
    stored = JSON.parse((await AsyncStorage.getItem(STORAGE_KEY))!);
    expect(stored.address).toBe('Addr');
    await ReactTestRenderer.act(async () => { await new Promise<void>(r => setTimeout(r, 400)); });
    await press(root, 'Undo last save');
    await ReactTestRenderer.act(async () => { await new Promise<void>(r => setTimeout(r, 400)); });
    stored = JSON.parse((await AsyncStorage.getItem(STORAGE_KEY))!);
    expect(stored.latitude).toBe(1.5);
    // the undone spot is kept in history, the restored one is not duplicated there
    const hist = JSON.parse((await AsyncStorage.getItem(HISTORY_KEY))!);
    expect(hist.map((h: {latitude: number}) => h.latitude)).toEqual([9]);
    await ReactTestRenderer.act(async () => root.unmount());
  });

  test('restoring a spot from history swaps it with the current one', async () => {
    const older = { ...spot, latitude: 7, savedAt: 1000, time: '08:00:00' };
    const current = { ...spot, savedAt: 2000 };
    await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(current));
    await AsyncStorage.setItem(HISTORY_KEY, JSON.stringify([older]));
    let root!: ReactTestRenderer.ReactTestRenderer;
    await ReactTestRenderer.act(async () => {
      root = ReactTestRenderer.create(<App />);
    });
    await press(root, 'Open menu');
    await press(root, 'Location history');
    await press(root, `Restore spot saved ${older.time} ${older.date}`);
    expect(JSON.parse((await AsyncStorage.getItem(STORAGE_KEY))!).latitude).toBe(7);
    const hist = JSON.parse((await AsyncStorage.getItem(HISTORY_KEY))!);
    expect(hist.map((h: {latitude: number}) => h.latitude)).toEqual([1.5]);
    await ReactTestRenderer.act(async () => { await new Promise<void>(r => setTimeout(r, 400)); });
    await ReactTestRenderer.act(async () => root.unmount());
  });

  test('history: remove one entry, then clear all after confirming', async () => {
    const a = { ...spot, latitude: 7, savedAt: 1000, time: '08:00:00' };
    const b = { ...spot, latitude: 8, savedAt: 1500, time: '09:00:00' };
    await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify({ ...spot, savedAt: 2000 }));
    await AsyncStorage.setItem(HISTORY_KEY, JSON.stringify([b, a]));
    let root!: ReactTestRenderer.ReactTestRenderer;
    await ReactTestRenderer.act(async () => {
      root = ReactTestRenderer.create(<App />);
    });
    await press(root, 'Open menu');
    await press(root, 'Location history');
    await press(root, `Remove spot saved ${b.time} ${b.date}`);
    let hist = JSON.parse((await AsyncStorage.getItem(HISTORY_KEY))!);
    expect(hist.map((h: {latitude: number}) => h.latitude)).toEqual([7]);
    // current spot untouched
    expect(JSON.parse((await AsyncStorage.getItem(STORAGE_KEY))!).latitude).toBe(1.5);

    const alert = jest.spyOn(Alert, 'alert').mockImplementation((_t, _m, buttons) => {
      buttons!.find(btn => btn.text === 'Clear')!.onPress!();
    });
    await press(root, 'Clear location history');
    expect(alert).toHaveBeenCalledWith('Clear location history?', expect.any(String), expect.any(Array));
    hist = JSON.parse((await AsyncStorage.getItem(HISTORY_KEY))!);
    expect(hist).toEqual([]);
    expect(JSON.parse((await AsyncStorage.getItem(STORAGE_KEY))!).latitude).toBe(1.5);
    await ReactTestRenderer.act(async () => root.unmount());
  });

  test('settings: clock choice is saved', async () => {
    let root!: ReactTestRenderer.ReactTestRenderer;
    await ReactTestRenderer.act(async () => {
      root = ReactTestRenderer.create(<App />);
    });
    await press(root, 'Open menu');
    await press(root, 'Settings');
    await press(root, 'Maps app: Google Maps');
    expect(JSON.parse((await AsyncStorage.getItem(SETTINGS_KEY))!).mapsApp).toBe('google');
    const selected = root.root.findAll(n => n.props.accessibilityLabel === 'Maps app: Google Maps' && n.props.accessibilityState?.selected);
    expect(selected.length).toBeGreaterThan(0);
    await ReactTestRenderer.act(async () => root.unmount());
  });

  test('saving again within 30 m replaces the spot without adding history', async () => {
    grantAndroid('granted');
    (globalThis as {fetch: unknown}).fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
    await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify({ ...spot, latitude: 25, longitude: 55, savedAt: 1 }));
    mockGeo.getCurrentPosition.mockImplementation((ok: Function) =>
      ok({ coords: { latitude: 25.0001, longitude: 55 } }), // ~11 m away
    );
    let root!: ReactTestRenderer.ReactTestRenderer;
    await ReactTestRenderer.act(async () => {
      root = ReactTestRenderer.create(<App />);
    });
    await press(root, 'Save location');
    expect(JSON.parse((await AsyncStorage.getItem(STORAGE_KEY))!).latitude).toBe(25.0001);
    expect(await AsyncStorage.getItem(HISTORY_KEY)).toBeNull(); // nothing pushed
    await ReactTestRenderer.act(async () => { await new Promise<void>(r => setTimeout(r, 400)); });
    await ReactTestRenderer.act(async () => root.unmount());
  });

  test('lowering history size asks, then trims to the newest spots', async () => {
    const many = Array.from({ length: 15 }, (_, i) => ({ ...spot, latitude: i, savedAt: 1000 + i }));
    await AsyncStorage.setItem(HISTORY_KEY, JSON.stringify(many));
    const alert = jest.spyOn(Alert, 'alert').mockImplementation((_t, _m, buttons) => {
      buttons!.find(btn => btn.text === 'Remove')!.onPress!();
    });
    let root!: ReactTestRenderer.ReactTestRenderer;
    await ReactTestRenderer.act(async () => {
      root = ReactTestRenderer.create(<App />);
    });
    await press(root, 'Open menu');
    await press(root, 'Settings');
    await press(root, 'History size: 10 spots');
    expect(alert).toHaveBeenCalledWith('Shorten history?', expect.stringMatching(/5 older spots/), expect.any(Array));
    const hist = JSON.parse((await AsyncStorage.getItem(HISTORY_KEY))!);
    expect(hist).toHaveLength(10);
    expect(hist[0].savedAt).toBe(1014);
    expect(JSON.parse((await AsyncStorage.getItem(SETTINGS_KEY))!).historyLimit).toBe(10);
    await ReactTestRenderer.act(async () => root.unmount());
  });

  test('saves offline: spot stored without address, offline banner shown', async () => {
    grantAndroid('granted');
    (globalThis as {fetch: unknown}).fetch = jest.fn().mockRejectedValue(new TypeError('Network request failed'));
    mockGeo.getCurrentPosition.mockImplementation((ok: Function) =>
      ok({ coords: { latitude: 3, longitude: 4, accuracy: 12 } }),
    );
    let root!: ReactTestRenderer.ReactTestRenderer;
    await ReactTestRenderer.act(async () => {
      root = ReactTestRenderer.create(<App />);
    });
    await press(root, 'Save location');
    await ReactTestRenderer.act(async () => { await new Promise<void>(r => setTimeout(r, 10)); });
    const stored = JSON.parse((await AsyncStorage.getItem(STORAGE_KEY))!);
    expect(stored).toMatchObject({ latitude: 3, longitude: 4, accuracy: 12, address: null });
    const text = JSON.stringify(root.toJSON());
    expect(text).toMatch(/Offline/);
    expect(text).toMatch(/back online/);
    await ReactTestRenderer.act(async () => root.unmount());
  });

  test('a second tap while saving is ignored', async () => {
    grantAndroid('granted');
    (globalThis as {fetch: unknown}).fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
    let finish!: Function;
    mockGeo.getCurrentPosition.mockImplementation((ok: Function) => { finish = ok; });
    let root!: ReactTestRenderer.ReactTestRenderer;
    await ReactTestRenderer.act(async () => {
      root = ReactTestRenderer.create(<App />);
    });
    await press(root, 'Save location');
    await press(root, 'Save location');
    expect(mockGeo.getCurrentPosition).toHaveBeenCalledTimes(1);
    await ReactTestRenderer.act(async () => { finish({ coords: { latitude: 5, longitude: 6 } }); });
    await ReactTestRenderer.act(async () => root.unmount());
  });

  test('GPS failure shows an alert and does not store', async () => {
    grantAndroid('granted');
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    mockGeo.getCurrentPosition.mockImplementation((_ok: Function, err: Function) =>
      err({ code: 3, message: 'timeout' }),
    );
    let root!: ReactTestRenderer.ReactTestRenderer;
    await ReactTestRenderer.act(async () => {
      root = ReactTestRenderer.create(<App />);
    });
    await press(root, 'Save location');
    expect(alert).toHaveBeenCalled();
    expect(await AsyncStorage.getItem(STORAGE_KEY)).toBeNull();
    await ReactTestRenderer.act(async () => root.unmount());
  });
});
