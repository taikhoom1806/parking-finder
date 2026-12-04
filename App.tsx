import React, { useState, useEffect, useRef, useCallback } from 'react'
import {
  StyleSheet, View, Text, TouchableOpacity, PermissionsAndroid, Alert, Linking, Image, TextInput,
  Platform, AppState, Animated, ActivityIndicator, ScrollView, KeyboardAvoidingView, LayoutAnimation,
  Modal, Pressable, StatusBar, Switch, Easing, BackHandler, useWindowDimensions,
} from 'react-native'
import { SafeAreaProvider, SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context'
import Geolocation from 'react-native-geolocation-service'
import AsyncStorage from '@react-native-async-storage/async-storage'
import * as config from './config'

const { GEOAPIFY_KEY } = config

export const STORAGE_KEY = '@parking_location'
export const HISTORY_KEY = '@parking_history'
export const SETTINGS_KEY = '@settings'
export const HISTORY_LIMITS = [10, 20, 50] as const
export type HistoryLimit = typeof HISTORY_LIMITS[number]
const MAX_HISTORY_LIMIT: HistoryLimit = 50
export const MERGE_RADIUS_M = 30
const APP_VERSION: string = require('./package.json').version

// Nominatim usage policy: identifying User-Agent, max 1 request/second (enforced in lookupAddress).
// Optional contact for Nominatim's usage policy. Set NOMINATIM_CONTACT in the gitignored config.ts.
const configuredContact = (config as { NOMINATIM_CONTACT?: string }).NOMINATIM_CONTACT
const NOMINATIM_CONTACT = configuredContact && !configuredContact.endsWith('@example.com') ? configuredContact : null
const NOMINATIM_USER_AGENT = `ParkingFinder/0.0.1 (Parking Finder app${NOMINATIM_CONTACT ? `; ${NOMINATIM_CONTACT}` : ''})`
const NOMINATIM_MIN_GAP_MS = 1100
const FETCH_TIMEOUT_MS = 8000
const GPS_TIMEOUT_MS = 25000
const SLOW_FIX_HINT_MS = 6000
const SAVED_FLASH_MS = 1500
const PERSIST_DEBOUNCE_MS = 500
const RETRY_INTERVAL_MS = 20000
const UNDO_FADE_MS = 250
const POOR_ACCURACY_M = 100

export type Location = {
  latitude: number,
  longitude: number,
  time: string,
  date: string,
  floor: string | null,
  parkingNo: string | null,
  address: string | null,
  savedAt: number | null,   // epoch ms; null for spots saved by older versions
  accuracy: number | null,  // metres, from the GPS fix
}

export const storeLocation = async (location: Location | null) => {
  try {
    if (location) {
      await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(location))
    } else {
      await AsyncStorage.removeItem(STORAGE_KEY)
    }
  } catch (error) {
    console.log('Storage error:', error)
  }
}

const isValidLocation = (value: unknown): value is Location => {
  const v = value as Partial<Location> | null
  return !!v && typeof v === 'object' &&
    typeof v.latitude === 'number' && Number.isFinite(v.latitude) &&
    typeof v.longitude === 'number' && Number.isFinite(v.longitude)
}

const finiteOrNull = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) ? n : null)

export const loadLocation = async (): Promise<Location | null> => {
  try {
    const stored = await AsyncStorage.getItem(STORAGE_KEY)
    if (!stored) return null
    return normalizeLocation(JSON.parse(stored))
  } catch (error) {
    console.log('Load error:', error)
    return null
  }
}

const normalizeLocation = (parsed: unknown): Location | null => {
  if (!isValidLocation(parsed)) return null
  return {
      latitude: parsed.latitude,
      longitude: parsed.longitude,
      time: typeof parsed.time === 'string' ? parsed.time : '',
      date: typeof parsed.date === 'string' ? parsed.date : '',
      floor: typeof parsed.floor === 'string' ? parsed.floor : null,
      parkingNo: typeof parsed.parkingNo === 'string' ? parsed.parkingNo : null,
      address: typeof parsed.address === 'string' ? parsed.address : null,
      savedAt: finiteOrNull(parsed.savedAt),
      accuracy: finiteOrNull(parsed.accuracy),
  }
}

const PERMISSION_TITLE = 'Location permission needed'
const PERMISSION_MESSAGE = 'Where\'s My Car? needs your location to save your parking spot.'
const SETTINGS_MESSAGE = PERMISSION_MESSAGE + '\n\nPlease enable location access for this app in your phone settings.'

const alertOpenSettings = (message: string) => {
  Alert.alert(PERMISSION_TITLE, message, [
    { text: 'Cancel', style: 'cancel' },
    { text: 'Open Settings', onPress: () => { Linking.openSettings().catch(() => {}) } },
  ])
}

export const requestLocationPermissions = async (): Promise<boolean> => {
  try {
    if (Platform.OS === 'ios') {
      const result = await Geolocation.requestAuthorization('whenInUse')
      if (result === 'granted') return true
      if (result === 'disabled') {
        Alert.alert('Location services are off', 'Please turn on Location Services in your phone settings.')
      } else {
        alertOpenSettings(SETTINGS_MESSAGE)
      }
      return false
    }
    // Android 12+ lets the user grant only approximate (coarse) location; accept either.
    const { ACCESS_FINE_LOCATION: FINE, ACCESS_COARSE_LOCATION: COARSE } = PermissionsAndroid.PERMISSIONS
    const results = await PermissionsAndroid.requestMultiple([FINE, COARSE])
    const { GRANTED, NEVER_ASK_AGAIN } = PermissionsAndroid.RESULTS
    if (results[FINE] === GRANTED || results[COARSE] === GRANTED) {
      return true
    }
    if (results[FINE] === NEVER_ASK_AGAIN || results[COARSE] === NEVER_ASK_AGAIN) {
      alertOpenSettings(SETTINGS_MESSAGE)
    } else {
      Alert.alert(PERMISSION_TITLE, PERMISSION_MESSAGE)
    }
    return false
  } catch (error) {
    console.log('Permission error:', error)
    return false
  }
}

export const getCoordinates = (): Promise<{latitude: number, longitude: number, accuracy: number | null}> => {
  return new Promise((resolve, reject) => {
    Geolocation.getCurrentPosition(
      (position) => {
        resolve({
          latitude: position.coords.latitude,
          longitude: position.coords.longitude,
          accuracy: finiteOrNull(position.coords.accuracy),
        })
      },
      (error) => {
        reject(error)
      },
      {
        enableHighAccuracy: true,
        // GPS works offline, but a cold fix without internet assistance can take longer.
        timeout: GPS_TIMEOUT_MS,
        maximumAge: 5000,
        // Android: don't block on the Google "Location Accuracy" (wifi scanning) prompt.
        // Without these, declining it (common when offline) fails the save even though GPS works.
        showLocationDialog: false,
        forceRequestLocation: true,
      }
    )
  })
}

// 'offline': the request never reached the server (no connection / timeout).
// 'failed': the server answered with an error. 'none': no address exists for the spot.
export type AddressResult =
  | { status: 'found', address: string }
  | { status: 'none' }
  | { status: 'failed' }
  | { status: 'offline' }

let lastGeocodeAt = 0
export const resetGeocoderRateLimit = () => { lastGeocodeAt = 0 }

export const lookupAddress = async (lat: number, lon: number): Promise<AddressResult> => {
  // Reserve a slot before waiting, so overlapping calls (save + retry tick) still queue 1.1 s apart.
  const slot = Math.max(Date.now(), lastGeocodeAt + NOMINATIM_MIN_GAP_MS)
  lastGeocodeAt = slot
  const wait = slot - Date.now()
  if (wait > 0) await new Promise<void>(r => setTimeout(() => r(), wait))

  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    const response = await fetch(
      `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lon}`,
      {
        headers: { 'User-Agent': NOMINATIM_USER_AGENT, 'Accept': 'application/json' },
        signal: controller.signal,
      },
    )
    if (!response.ok) return { status: 'failed' }
    const data = await response.json()
    return typeof data?.display_name === 'string'
      ? { status: 'found', address: data.display_name }
      : { status: 'none' }
  } catch (error) {
    console.log('Geocoding error:', error)
    return { status: 'offline' }
  } finally {
    clearTimeout(timeoutId)
  }
}

// true if the host answered at all (any HTTP status), false if there's no connection.
export const isReachable = async (url: string): Promise<boolean> => {
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    await fetch(url, { method: 'HEAD', signal: controller.signal })
    return true
  } catch {
    return false
  } finally {
    clearTimeout(timeoutId)
  }
}

export type MapsApp = 'default' | 'google' | 'waze'

export const buildMapsUrl = (lat: number, lon: number, app: MapsApp = 'default', os: string = Platform.OS) => {
  // Google Maps: walking directions back to the car. These https links open the app if it's installed.
  if (app === 'google') return `https://www.google.com/maps/dir/?api=1&destination=${lat},${lon}&travelmode=walking`
  if (app === 'waze') return `https://waze.com/ul?ll=${lat},${lon}&navigate=yes`
  return os === 'ios'
    ? `http://maps.apple.com/?ll=${lat},${lon}&q=Parked%20Car`
    : `geo:${lat},${lon}?q=${lat},${lon}(Parked%20Car)`
}

const locationErrorMessage = (error: unknown) => {
  const code = (error as {code?: number} | null)?.code
  if (code === 1) return 'Location permission was denied. Please enable it in your phone settings.'
  if (code === 3) return 'Getting your location timed out. Try again with a clearer view of the sky.'
  return 'Could not get location. Make sure location (GPS) is turned on.'
}

export const sameSpot = (a: Location | null, b: Location | null) =>
  !!a && !!b && a.latitude === b.latitude && a.longitude === b.longitude &&
  a.savedAt === b.savedAt && a.time === b.time && a.date === b.date

// Newest first, no duplicates, capped.
export const addToHistory = (history: Location[], loc: Location, limit: number = 20) =>
  [loc, ...history.filter(h => !sameSpot(h, loc))]
    .sort((a, b) => (b.savedAt ?? 0) - (a.savedAt ?? 0))
    .slice(0, limit)

// Great-circle distance in metres.
export const distanceMeters = (a: {latitude: number, longitude: number}, b: {latitude: number, longitude: number}) => {
  const R = 6371000
  const rad = (d: number) => d * Math.PI / 180
  const dLat = rad(b.latitude - a.latitude)
  const dLon = rad(b.longitude - a.longitude)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLon / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(h))
}

export const formatSpotTime = (loc: Location, opts: { clock24: boolean, showSeconds: boolean }) => {
  if (!loc.savedAt) return loc.time // saved by an older version: keep the stored text
  return new Date(loc.savedAt).toLocaleTimeString([], {
    hour: 'numeric',
    minute: '2-digit',
    second: opts.showSeconds ? '2-digit' : undefined,
    hour12: !opts.clock24,
  })
}

export const removeFromHistory = (history: Location[], loc: Location | null) =>
  history.filter(h => !sameSpot(h, loc))

export const loadHistory = async (): Promise<Location[]> => {
  try {
    const stored = await AsyncStorage.getItem(HISTORY_KEY)
    const parsed: unknown = stored ? JSON.parse(stored) : []
    if (!Array.isArray(parsed)) return []
    return parsed
      .map(normalizeLocation)
      .filter((l): l is Location => !!l)
      .sort((a, b) => (b.savedAt ?? 0) - (a.savedAt ?? 0)) // newest first, whatever order it was stored in
  } catch (error) {
    console.log('History load error:', error)
    return []
  }
}

const storeHistory = async (history: Location[]) => {
  try {
    await AsyncStorage.setItem(HISTORY_KEY, JSON.stringify(history))
  } catch (error) {
    console.log('History storage error:', error)
  }
}

export const MAP_STYLES = [
  { value: 'osm-carto', label: 'Standard' },
  { value: 'osm-bright', label: 'Bright' },
  { value: 'positron', label: 'Minimal' },
  { value: 'dark-matter', label: 'Dark' },
] as const
export type MapStyle = typeof MAP_STYLES[number]['value']

export type Settings = {
  mergeNearby: boolean,
  historyLimit: HistoryLimit,
  mapStyle: MapStyle,
  mapsApp: MapsApp,
  clock24: boolean,
  showSeconds: boolean,
}
export const DEFAULT_SETTINGS: Settings = {
  mergeNearby: true,
  historyLimit: 20,
  mapStyle: 'osm-carto',
  mapsApp: 'default',
  clock24: false,
  showSeconds: true,
}

const oneOf = <T,>(value: unknown, allowed: readonly T[], fallback: T): T =>
  allowed.includes(value as T) ? (value as T) : fallback
const bool = (value: unknown, fallback: boolean) => (typeof value === 'boolean' ? value : fallback)

export const loadSettings = async (): Promise<Settings> => {
  try {
    const stored = await AsyncStorage.getItem(SETTINGS_KEY)
    const p = stored ? JSON.parse(stored) : {}
    const d = DEFAULT_SETTINGS
    return {
      mergeNearby: bool(p?.mergeNearby, d.mergeNearby),
      historyLimit: oneOf(p?.historyLimit, HISTORY_LIMITS, d.historyLimit),
      mapStyle: oneOf(p?.mapStyle, MAP_STYLES.map(m => m.value), d.mapStyle),
      mapsApp: oneOf(p?.mapsApp, ['default', 'google', 'waze'] as const, d.mapsApp),
      clock24: bool(p?.clock24, d.clock24),
      showSeconds: bool(p?.showSeconds, d.showSeconds),
    }
  } catch (error) {
    console.log('Settings load error:', error)
    return DEFAULT_SETTINGS
  }
}

const storeSettings = async (settings: Settings) => {
  try {
    await AsyncStorage.setItem(SETTINGS_KEY, JSON.stringify(settings))
  } catch (error) {
    console.log('Settings storage error:', error)
  }
}

type AddressStatus = 'idle' | 'loading' | 'failed' | 'none'
type MapStatus = 'loading' | 'loaded' | 'failed'

const ParkingFinder = () => {
  const [location, setLocation] = useState<Location | null>(null)
  const [prevLocation, setPrevLocation] = useState<Location | null>(null)
  const [saving, setSaving] = useState(false)
  const [slowFix, setSlowFix] = useState(false)
  const [justSaved, setJustSaved] = useState(false)
  const [showParkingInfo, setShowParkingInfo] = useState(false)
  const [addressStatus, setAddressStatus] = useState<AddressStatus>('idle')
  const [mapState, setMapState] = useState<{ url: string | null, status: MapStatus }>({ url: null, status: 'loading' })
  const [mapRetry, setMapRetry] = useState(0)
  const [offline, setOffline] = useState(false)
  // Why the map failed: true = no connection (retry), false = service error e.g. bad/expired key (don't retry), null = unknown.
  const [mapOffline, setMapOffline] = useState<boolean | null>(null)
  const [history, setHistory] = useState<Location[]>([])
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS)
  const [menuVisible, setMenuVisible] = useState(false)
  const drawerAnim = useRef(new Animated.Value(0)).current
  const { width: screenWidth } = useWindowDimensions()
  const drawerWidth = Math.min(320, screenWidth * 0.8)
  const [page, setPage] = useState<'history' | 'settings' | null>(null)

  const settingsRef = useRef<Settings>(DEFAULT_SETTINGS)
  settingsRef.current = settings
  const insets = useSafeAreaInsets()

  const locationRef = useRef<Location | null>(null)
  const historyRef = useRef<Location[]>([])
  const savingRef = useRef(false)
  const mountedRef = useRef(true)
  const addressSeq = useRef(0)
  const persistTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const slowFixTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const savedFlashTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const retryRef = useRef<() => void>(() => {})
  const mapFailedRef = useRef(false)
  const undoAnim = useRef(new Animated.Value(0)).current

  const updateLocation = useCallback((loc: Location | null) => {
    locationRef.current = loc
    setLocation(loc)
  }, [])

  const updateHistory = useCallback((next: Location[]) => {
    historyRef.current = next
    setHistory(next)
    storeHistory(next)
  }, [])

  const flushPersist = useCallback(() => {
    if (persistTimer.current) {
      clearTimeout(persistTimer.current)
      persistTimer.current = null
      storeLocation(locationRef.current)
    }
  }, [])

  // Reverse-geocodes in the background so saving never waits on the network.
  const resolveAddress = useCallback(async (target: Location) => {
    const seq = ++addressSeq.current
    setAddressStatus('loading')
    const result = await lookupAddress(target.latitude, target.longitude)
    if (!mountedRef.current || seq !== addressSeq.current) return
    const current = locationRef.current
    if (!sameSpot(current, target)) {
      // The spot was replaced while looking it up: still fill in its history entry.
      if (result.status === 'found' && historyRef.current.some(h => sameSpot(h, target))) {
        updateHistory(historyRef.current.map(h => (sameSpot(h, target) ? { ...h, address: result.address } : h)))
      }
      setAddressStatus('idle')
      return
    }
    if (result.status === 'found') {
      const updated = { ...current!, address: result.address }
      updateLocation(updated)
      storeLocation(updated)
      setAddressStatus('idle')
      setOffline(false)
      // We're back online: reload a map that failed instead of waiting for the next retry tick.
      if (mapFailedRef.current) setMapRetry(n => n + 1)
    } else if (result.status === 'none') {
      setAddressStatus('none')
      setOffline(false)
    } else {
      setAddressStatus('failed')
      setOffline(result.status === 'offline')
    }
  }, [updateLocation, updateHistory])

  const editField = (field: 'floor' | 'parkingNo', text: string) => {
    const prev = locationRef.current
    if (!prev) return
    updateLocation({ ...prev, [field]: text })
    if (persistTimer.current) clearTimeout(persistTimer.current)
    persistTimer.current = setTimeout(() => {
      persistTimer.current = null
      storeLocation(locationRef.current)
    }, PERSIST_DEBOUNCE_MS)
  }

  const saveLocation = async () => {
    if (savingRef.current) return
    savingRef.current = true
    try {
      const hasPermission = await requestLocationPermissions()
      if (!hasPermission || !mountedRef.current) return

      setSaving(true)
      slowFixTimer.current = setTimeout(() => setSlowFix(true), SLOW_FIX_HINT_MS)
      const {latitude, longitude, accuracy} = await getCoordinates()
      if (!mountedRef.current) return
      const date = new Date()
      const newLocation : Location = {
        latitude,
        longitude,
        time: date.toLocaleTimeString(),
        date: date.toDateString(),
        floor: null,
        parkingNo: null,
        address: null,
        savedAt: date.getTime(),
        accuracy,
      }
      flushPersist()
      const replaced = locationRef.current
      // Saving again right next to the current spot replaces it instead of filling history with duplicates.
      const merge = !!replaced && settingsRef.current.mergeNearby && distanceMeters(replaced, newLocation) <= MERGE_RADIUS_M
      if (replaced && !merge) updateHistory(addToHistory(historyRef.current, replaced, settingsRef.current.historyLimit))
      setPrevLocation(replaced)
      updateLocation(newLocation)
      await storeLocation(newLocation)
      if (!mountedRef.current) return

      setJustSaved(true)
      if (savedFlashTimer.current) clearTimeout(savedFlashTimer.current)
      savedFlashTimer.current = setTimeout(() => setJustSaved(false), SAVED_FLASH_MS)
      resolveAddress(newLocation)
    } catch (error) {
      console.log('GPS Error:', error)
      Alert.alert('Could not save location', locationErrorMessage(error))
    } finally {
      savingRef.current = false
      if (slowFixTimer.current) clearTimeout(slowFixTimer.current)
      slowFixTimer.current = null
      if (mountedRef.current) {
        setSaving(false)
        setSlowFix(false)
      }
    }
  }

  // Undo swaps back to the previous spot. The undone spot goes into history so nothing is lost.
  const revertSavedLocation = async () => {
    if (savingRef.current) return
    flushPersist()
    const restored = prevLocation
    const undone = locationRef.current
    let nextHistory = removeFromHistory(historyRef.current, restored)
    if (undone) nextHistory = addToHistory(nextHistory, undone, settingsRef.current.historyLimit)
    updateHistory(nextHistory)
    updateLocation(restored)
    setPrevLocation(null)
    addressSeq.current++ // drop any lookup still running for the undone spot
    setAddressStatus('idle')
    await storeLocation(restored)
    if (restored && !restored.address) resolveAddress(restored)
  }

  const restoreFromHistory = async (item: Location) => {
    if (savingRef.current) return
    flushPersist()
    const current = locationRef.current
    let nextHistory = removeFromHistory(historyRef.current, item)
    if (current) nextHistory = addToHistory(nextHistory, current, settingsRef.current.historyLimit)
    updateHistory(nextHistory)
    setPrevLocation(current)
    updateLocation(item)
    addressSeq.current++
    setAddressStatus('idle')
    await storeLocation(item)
    if (!item.address) resolveAddress(item)
    setPage(null)
  }

  const changeHistoryLimit = (limit: HistoryLimit) => {
    const extra = historyRef.current.length - limit
    const apply = () => {
      updateSettings({ historyLimit: limit })
      if (extra > 0) updateHistory(historyRef.current.slice(0, limit))
    }
    if (extra <= 0) return apply()
    Alert.alert(
      'Shorten history?',
      `Only the newest ${limit} spots are kept, so ${extra} older spot${extra === 1 ? '' : 's'} will be removed.`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Remove', style: 'destructive', onPress: apply },
      ],
    )
  }

  const updateSettings = (next: Partial<Settings>) => {
    setSettings(prev => {
      const merged = { ...prev, ...next }
      storeSettings(merged)
      return merged
    })
  }

  const removeFromHistoryList = (item: Location) => {
    LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut)
    updateHistory(removeFromHistory(historyRef.current, item))
  }

  const clearHistory = () => {
    Alert.alert(
      'Clear location history?',
      'This removes all previous spots. Your current spot is kept. This can\'t be undone.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Clear', style: 'destructive', onPress: () => {
          LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut)
          updateHistory([])
        } },
      ],
    )
  }

  const mapThumbnailUrl = location
    ? `https://maps.geoapify.com/v1/staticmap?style=${settings.mapStyle}&width=600&height=300&center=lonlat:${location.longitude},${location.latitude}&zoom=16&marker=lonlat:${location.longitude},${location.latitude};color:%23ff0000;size:large&apiKey=${GEOAPIFY_KEY}`
    : null

  // Status is tied to the URL, so a new spot starts as 'loading'. A retry keeps the URL,
  // so the offline card stays up until the image actually loads.
  const mapStatus: MapStatus = mapState.url === mapThumbnailUrl ? mapState.status : 'loading'
  mapFailedRef.current = mapStatus === 'failed' && mapOffline !== false

  // Re-try whatever needed the internet (address, map image) once the connection is back.
  const needsAddress = !!location && !location.address && addressStatus === 'failed'
  const needsMap = !!location && mapStatus === 'failed' && mapOffline !== false
  const retryNow = useCallback(() => {
    const current = locationRef.current
    if (!current) return
    if (!current.address && addressStatus === 'failed') resolveAddress(current)
    if (mapStatus === 'failed' && mapOffline !== false) setMapRetry(n => n + 1)
  }, [addressStatus, mapStatus, mapOffline, resolveAddress])
  retryRef.current = retryNow

  useEffect(() => {
    if (!needsAddress && !needsMap) return
    const id = setInterval(() => retryRef.current(), RETRY_INTERVAL_MS)
    return () => clearInterval(id)
  }, [needsAddress, needsMap])

  useEffect(() => {
    mountedRef.current = true
    loadLocation().then(loc => {
      // Don't overwrite a spot saved while the stored one was still loading.
      if (!loc || !mountedRef.current) return
      if (!locationRef.current) {
        updateLocation(loc)
        if (!loc.address) resolveAddress(loc)
      } else if (!sameSpot(loc, locationRef.current)) {
        // A save finished before the stored spot loaded: keep the old one in history.
        updateHistory(addToHistory(historyRef.current, loc, MAX_HISTORY_LIMIT))
      }
    })
    loadSettings().then(loaded => { if (mountedRef.current) setSettings(loaded) })
    loadHistory().then(h => {
      // Merge with anything added while loading.
      if (!mountedRef.current) return
      const pending = historyRef.current
      const merged = pending.reduce((acc, l) => addToHistory(acc, l, MAX_HISTORY_LIMIT), h)
      historyRef.current = merged
      setHistory(merged)
      if (pending.length) storeHistory(merged) // a save already overwrote storage with a partial list
    })
    const sub = AppState.addEventListener('change', state => {
      if (state === 'active') {
        retryRef.current()
      } else {
        flushPersist()
      }
    })
    return () => {
      mountedRef.current = false
      sub.remove()
      if (slowFixTimer.current) clearTimeout(slowFixTimer.current)
      if (savedFlashTimer.current) clearTimeout(savedFlashTimer.current)
      flushPersist()
    }
  }, [updateLocation, updateHistory, flushPersist, resolveAddress])

  // Fade the undo button in when it becomes available and out when it goes away.
  const undoVisible = !!prevLocation
  const undoShownRef = useRef(false)
  useEffect(() => {
    if (undoShownRef.current === undoVisible) return
    undoShownRef.current = undoVisible
    Animated.timing(undoAnim, {
      toValue: undoVisible ? 1 : 0,
      duration: UNDO_FADE_MS,
      useNativeDriver: false, // animating colours
    }).start()
  }, [undoVisible, undoAnim])

  // Kept for the DELETE SAVE button, which is not shown for now.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const deleteLocation = async () => {
    flushPersist()
    updateLocation(null)
    setPrevLocation(null)
    await storeLocation(null)
  }

  const openInMaps = () => {
    if (location) {
      Linking.openURL(buildMapsUrl(location.latitude, location.longitude, settings.mapsApp)).catch(() =>
        Alert.alert('Could not open maps', 'No maps app is available on this device.'))
    }
  }

  const onMapError = () => {
    const url = mapThumbnailUrl
    if (!url) return
    setMapState({ url, status: 'failed' })
    // Tell "no internet" apart from a Geoapify error (bad key, quota), so we don't claim to be offline.
    isReachable(url).then(reachable => {
      if (!mountedRef.current) return
      setMapOffline(!reachable)
      if (!reachable) setOffline(true)
    })
  }

  const toggleParkingInfo = () => {
    LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut)
    setShowParkingInfo(v => !v)
  }

  const openMenu = () => {
    setMenuVisible(true)
    Animated.timing(drawerAnim, { toValue: 1, duration: 240, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start()
  }

  const closeMenu = useCallback(() => {
    Animated.timing(drawerAnim, { toValue: 0, duration: 200, easing: Easing.in(Easing.cubic), useNativeDriver: true }).start(({ finished }) => {
      if (finished && mountedRef.current) setMenuVisible(false)
    })
  }, [drawerAnim])

  // Android back button closes the drawer first.
  useEffect(() => {
    if (!menuVisible) return
    const sub = BackHandler.addEventListener('hardwareBackPress', () => { closeMenu(); return true })
    return () => sub.remove()
  }, [menuVisible, closeMenu])

  const openPage = (next: 'history' | 'settings') => {
    setPage(next)
    closeMenu()
  }

  const coordsText = location ? `${location.latitude.toFixed(5)}, ${location.longitude.toFixed(5)}` : ''

  let addressNode: React.ReactNode
  if (!location) {
    addressNode = <Text style={styles.mutedText}>N/A</Text>
  } else if (location.address) {
    addressNode = location.address
  } else if (addressStatus === 'loading') {
    addressNode = <Text style={styles.mutedText}>Finding address...</Text>
  } else if (addressStatus === 'failed') {
    addressNode = <Text style={styles.mutedText}>{offline ? 'Address will load when back online' : 'Address unavailable right now'}</Text>
  } else {
    addressNode = coordsText
  }

  const poorAccuracy = !!location?.accuracy && location.accuracy > POOR_ACCURACY_M

  const undoBg = undoAnim.interpolate({ inputRange: [0, 1], outputRange: [theme.undoOffBg, theme.undoOnBg] })
  const undoBorder = undoAnim.interpolate({ inputRange: [0, 1], outputRange: [theme.undoOffBorder, theme.undoOnBorder] })
  const undoText = undoAnim.interpolate({ inputRange: [0, 1], outputRange: [theme.undoOffText, theme.undoOnText] })

  let saveLabel = 'SAVE LOCATION'
  if (saving) saveLabel = 'LOCATING...'
  else if (justSaved) saveLabel = 'SAVED'

  const pageTitle = page === 'history' ? 'Location History' : 'Settings'

  return (
    <View style={styles.background}>
      <StatusBar barStyle="light-content" backgroundColor="transparent" translucent />
      <SafeAreaView style={styles.flex}>
        <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView style={styles.flex} keyboardShouldPersistTaps="handled">

        <View style={styles.header}>
          <Text style={styles.titleText} numberOfLines={1} adjustsFontSizeToFit>Where's My Car?</Text>
          <TouchableOpacity style={styles.menuButton} onPress={openMenu} hitSlop={12} accessibilityRole="button" accessibilityLabel="Open menu">
            <View style={styles.menuBar} />
            <View style={styles.menuBar} />
            <View style={styles.menuBar} />
          </TouchableOpacity>
        </View>

        <Text style = {[styles.textPadded, styles.subheading]}>Last Saved Time</Text>
        <Text style = {styles.textPadded}>
          {location ?
            <>
              <Text>{formatSpotTime(location, settings)}</Text>
              <Text style = {styles.mutedText}> on {location.date}</Text>
            </>
          : <Text style = {styles.mutedText}>N/A</Text>}
        </Text>

        <Text style = {[styles.textPadded, styles.subheading]}>Location Preview</Text>
        <Text style = {[styles.textPadded, styles.fixedLine]} numberOfLines={1}>{addressNode}</Text>

        {/* gmaps container */}
        <TouchableOpacity style = {styles.gmapsContainer} onPress={openInMaps} accessibilityRole="button" accessibilityLabel="Open saved parking spot in maps" disabled={!location}>
          {mapThumbnailUrl ? (
            <>
              <Image
                key={`${mapThumbnailUrl}#${mapRetry}`}
                source={{ uri: mapThumbnailUrl }}
                style={styles.mapImage}
                accessibilityLabel="Map of saved parking spot"
                onLoad={() => { setMapState({ url: mapThumbnailUrl, status: 'loaded' }); setOffline(o => (addressStatus === 'failed' ? o : false)) }}
                onError={onMapError}
              />
              {mapStatus === 'loading' && (
                <View style={styles.mapOverlay}>
                  <ActivityIndicator color={theme.text} />
                </View>
              )}
              {mapStatus === 'failed' && (
                <View style={[styles.mapOverlay, styles.mapFallback]}>
                  <Text style={styles.mapFallbackTitle}>{mapOffline === false ? 'Map preview unavailable' : 'Map preview needs internet'}</Text>
                  <Text style={styles.mutedText}>Your spot is saved. Tap to open it in maps.</Text>
                  <Text style={styles.mapFallbackCoords}>{coordsText}</Text>
                </View>
              )}
            </>
          ) : (
            <Text style={styles.mutedText}>No location saved yet!</Text>
          )}
          {(offline || poorAccuracy) && (
            <View style={styles.mapChips} pointerEvents="none">
              {offline ? (
                <View style={styles.mapChip} accessibilityRole="alert">
                  <Text style={styles.mapChipWarn}>● Offline · spot saved on phone</Text>
                </View>
              ) : <View />}
              {poorAccuracy && (
                <View style={styles.mapChip}>
                  <Text style={styles.mapChipWarn}>{`Approx. ±${Math.round(location!.accuracy!)} m`}</Text>
                </View>
              )}
            </View>
          )}
        </TouchableOpacity>

        {/* add parking info dropdown */}
        <TouchableOpacity style={styles.parkingInfoToggle} onPress={toggleParkingInfo} accessibilityRole="button" accessibilityLabel="Add parking info" accessibilityState={{ expanded: showParkingInfo }}>
          <Text style={styles.parkingInfoArrow}>{showParkingInfo ? '▽' : '▷'}</Text>
          <Text style={styles.parkingInfoToggleText}>Add Parking Info</Text>
        </TouchableOpacity>

        {showParkingInfo && (
          <View style={styles.parkingInfoContainer}>
            <View style={styles.parkingInfoRow}>
              <Text style={styles.parkingInfoLabel}>Floor:</Text>
              <TextInput
                style={styles.parkingInfoInput}
                placeholder="N/A"
                placeholderTextColor={theme.muted}
                value={location?.floor ?? ''}
                onChangeText={(text) => editField('floor', text)}
                accessibilityLabel="Floor"
                editable={!!location}
                maxLength={4}
                autoCapitalize="characters"
                autoCorrect={false}
              />
              <Text style={styles.parkingInfoLabel}>Parking No.:</Text>
              <TextInput
                style={styles.parkingInfoInput}
                placeholder="N/A"
                placeholderTextColor={theme.muted}
                value={location?.parkingNo ?? ''}
                onChangeText={(text) => editField('parkingNo', text)}
                accessibilityLabel="Parking number"
                editable={!!location}
                maxLength={5}
                autoCapitalize="characters"
                autoCorrect={false}
              />
            </View>
          </View>
        )}

        {/* save button */}
        <TouchableOpacity style = {[styles.saveButton, saving && styles.saveButtonDisabled]} onPress = {saveLocation} disabled = {saving} accessibilityRole="button" accessibilityLabel="Save location" accessibilityState={{ disabled: saving, busy: saving }}>
          <Text style = {[styles.buttonText, styles.saveButtonText]}>{saveLabel}</Text>
          {slowFix && (
            <Text style = {styles.saveHint}>Getting a GPS fix. Can take longer indoors or offline.</Text>
          )}
        </TouchableOpacity>

        {/* undo last save button */}
        <TouchableOpacity onPress = {revertSavedLocation} disabled = {!prevLocation || saving} accessibilityRole="button" accessibilityLabel="Undo last save" accessibilityState={{ disabled: !prevLocation }}>
          <Animated.View style = {[styles.undoSaveButton, { backgroundColor: undoBg, borderColor: undoBorder }]}>
            <Animated.Text style = {[styles.buttonText, styles.undoSaveButtonText, { color: undoText }]}>UNDO LAST SAVE</Animated.Text>
          </Animated.View>
        </TouchableOpacity>

        </ScrollView>
        </KeyboardAvoidingView>
      </SafeAreaView>

      {/* slide-in menu drawer (an overlay, not a Modal, so pages can open over it on iOS too) */}
      {menuVisible && (
        <View style={StyleSheet.absoluteFill}>
          <Animated.View style={[styles.drawerBackdrop, { opacity: drawerAnim }]}>
            <Pressable style={styles.flex} onPress={closeMenu} accessibilityLabel="Close menu" />
          </Animated.View>
          <Animated.View
            style={[
              styles.drawer,
              {
                width: drawerWidth,
                paddingTop: insets.top + 12,
                paddingBottom: insets.bottom + 16,
                transform: [{ translateX: drawerAnim.interpolate({ inputRange: [0, 1], outputRange: [drawerWidth, 0] }) }],
              },
            ]}
          >
            <View style={styles.drawerHeader}>
              <Text style={styles.drawerTitle}>Menu</Text>
              <TouchableOpacity onPress={closeMenu} hitSlop={12} accessibilityRole="button" accessibilityLabel="Close menu">
                <Text style={styles.drawerClose}>✕</Text>
              </TouchableOpacity>
            </View>

            <TouchableOpacity style={styles.drawerItem} onPress={() => openPage('history')} accessibilityRole="button" accessibilityLabel="Location history">
              <View style={styles.flexShrink}>
                <Text style={styles.drawerItemText}>Location History</Text>
                <Text style={styles.drawerItemDetail}>{`${history.length} saved spot${history.length === 1 ? '' : 's'}`}</Text>
              </View>
              <Text style={styles.drawerChevron}>›</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.drawerItem} onPress={() => openPage('settings')} accessibilityRole="button" accessibilityLabel="Settings">
              <View style={styles.flexShrink}>
                <Text style={styles.drawerItemText}>Settings</Text>
                <Text style={styles.drawerItemDetail}>History, map and time</Text>
              </View>
              <Text style={styles.drawerChevron}>›</Text>
            </TouchableOpacity>

            <View style={styles.flex} />
            <Text style={styles.drawerFooter}>{`Parking Finder · v${APP_VERSION}`}</Text>
          </Animated.View>
        </View>
      )}

      {/* full-screen pages: history and settings */}
      <Modal visible={page !== null} animationType="slide" statusBarTranslucent navigationBarTranslucent onRequestClose={() => setPage(null)}>
        <View style={styles.background}>
          <View style={[styles.flex, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
            <View style={styles.pageHeader}>
              <TouchableOpacity onPress={() => setPage(null)} hitSlop={12} accessibilityRole="button" accessibilityLabel="Back">
                <Text style={styles.pageBack}>‹ Back</Text>
              </TouchableOpacity>
              <Text style={styles.pageTitle}>{pageTitle}</Text>
              <View style={styles.pageHeaderSpacer} />
            </View>

            <ScrollView style={styles.flex} contentContainerStyle={styles.pageContent}>
              {page === 'history' && (
                history.length === 0 ? (
                  <Text style={[styles.mutedText, styles.historyEmpty]}>Previous spots will show up here when you save a new one.</Text>
                ) : (
                  <View style={styles.card}>
                    {history.map((item, index) => (
                      <TouchableOpacity
                        key={`${item.savedAt ?? item.time}-${item.latitude}-${item.longitude}`}
                        style={[styles.historyRow, index > 0 && styles.historyRowDivider]}
                        onPress={() => restoreFromHistory(item)}
                        accessibilityRole="button"
                        accessibilityLabel={`Restore spot saved ${item.time} ${item.date}`}
                      >
                        <View style={styles.flexShrink}>
                          <Text style={styles.historyTime}>{formatSpotTime(item, settings)}<Text style={styles.mutedText}> on {item.date}</Text></Text>
                          <Text style={styles.historyAddress} numberOfLines={1}>
                            {item.address ?? `${item.latitude.toFixed(5)}, ${item.longitude.toFixed(5)}`}
                          </Text>
                        </View>
                        <Text style={styles.historyRestore}>RESTORE</Text>
                        <TouchableOpacity
                          onPress={() => removeFromHistoryList(item)}
                          hitSlop={{ top: 10, bottom: 10, left: 6, right: 10 }}
                          accessibilityRole="button"
                          accessibilityLabel={`Remove spot saved ${item.time} ${item.date}`}
                        >
                          <Text style={styles.historyRemove}>✕</Text>
                        </TouchableOpacity>
                      </TouchableOpacity>
                    ))}
                    <TouchableOpacity style={styles.historyClear} onPress={clearHistory} accessibilityRole="button" accessibilityLabel="Clear location history">
                      <Text style={styles.historyClearText}>CLEAR HISTORY</Text>
                    </TouchableOpacity>
                  </View>
                )
              )}

              {page === 'settings' && (
                <>
                  <Text style={styles.sectionLabel}>HISTORY</Text>
                  <SwitchRow
                    label="Combine nearby saves"
                    hint={`Saving again within ${MERGE_RADIUS_M} m of your current spot replaces it instead of adding a history entry.`}
                    value={settings.mergeNearby}
                    onChange={v => updateSettings({ mergeNearby: v })}
                  />
                  <Text style={styles.settingLabel}>History size</Text>
                  <Segment
                    label="History size"
                    options={HISTORY_LIMITS.map(n => ({ value: n, label: `${n} spots` }))}
                    value={settings.historyLimit}
                    onChange={changeHistoryLimit}
                  />

                  <Text style={styles.sectionLabel}>MAP</Text>
                  <Text style={styles.settingLabel}>Map preview style</Text>
                  <Segment
                    label="Map style"
                    options={MAP_STYLES.map(m => ({ value: m.value, label: m.label }))}
                    value={settings.mapStyle}
                    onChange={v => updateSettings({ mapStyle: v })}
                  />
                  <Text style={styles.settingLabel}>Open spots in</Text>
                  <Segment
                    label="Maps app"
                    options={[
                      { value: 'default' as MapsApp, label: 'Default' },
                      { value: 'google' as MapsApp, label: 'Google Maps' },
                      { value: 'waze' as MapsApp, label: 'Waze' },
                    ]}
                    value={settings.mapsApp}
                    onChange={v => updateSettings({ mapsApp: v })}
                  />
                  <Text style={styles.settingHint}>
                    {settings.mapsApp === 'google'
                      ? 'Opens walking directions back to your car.'
                      : settings.mapsApp === 'waze'
                        ? 'Opens Waze navigation to your car.'
                        : 'Opens your phone\'s default maps app.'}
                  </Text>

                  <Text style={styles.sectionLabel}>TIME</Text>
                  <SwitchRow label="24-hour clock" value={settings.clock24} onChange={v => updateSettings({ clock24: v })} />
                  <SwitchRow label="Show seconds" value={settings.showSeconds} onChange={v => updateSettings({ showSeconds: v })} />

                  <Text style={styles.sectionLabel}>ABOUT</Text>
                  <View style={[styles.card, styles.aboutCard]}>
                    <Text style={styles.aboutTitle}>Parking Finder</Text>
                    <Text style={styles.mutedText}>{`Version ${APP_VERSION}`}</Text>
                    <Text style={styles.aboutText}>
                      Map previews by Geoapify. Addresses by Nominatim. Map data ©{' '}
                      <Text style={styles.link} onPress={() => { Linking.openURL('https://www.openstreetmap.org/copyright').catch(() => {}) }} accessibilityRole="link">
                        OpenStreetMap contributors
                      </Text>.
                    </Text>
                    <Text style={styles.aboutText}>Your spots are stored only on this phone.</Text>
                  </View>
                </>
              )}
            </ScrollView>
          </View>
        </View>
      </Modal>
    </View>
  )
}

const App = () => (
  <SafeAreaProvider>
    <ParkingFinder />
  </SafeAreaProvider>
)

type Theme = {
  bg: string,
  surface: string,       // buttons / toggles
  surfaceAlt: string,    // dropdown panels, cards
  border: string,
  text: string,
  muted: string,
  accent: string,
  warn: string,
  danger: string,
  divider: string,
  inputBg: string,
  saveBorder: string,
  saveOffBg: string,
  saveOffBorder: string,
  undoOffBg: string,
  undoOffBorder: string,
  undoOffText: string,
  undoOnBg: string,
  undoOnBorder: string,
  undoOnText: string,
  backdrop: string,
  statusBar: 'light-content' | 'dark-content',
}

const DARK: Theme = {
  bg: '#111111',
  surface: '#1c1c1c',
  surfaceAlt: '#242424',
  border: '#ffffff',
  text: '#ffffff',
  muted: '#7d7d7d',
  accent: '#73AB73',
  warn: '#c9a53c',
  danger: '#d07070',
  divider: '#3a3a3a',
  inputBg: '#111111',
  saveBorder: '#ffffff',
  saveOffBg: '#245c24',
  saveOffBorder: '#262626',
  undoOffBg: '#245c24',
  undoOffBorder: '#262626',
  undoOffText: '#003300',
  undoOnBg: '#003300',
  undoOnBorder: '#ffffff',
  undoOnText: '#73AB73',
  backdrop: 'rgba(0,0,0,0.5)',
  statusBar: 'light-content',
}

const makeStyles = (t: Theme) => StyleSheet.create ({
  background: {
    flex: 1,
    backgroundColor: t.bg,
  },
  flex: {
    flex: 1,
  },
  flexShrink: {
    flexShrink: 1,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingRight: 8,
    paddingTop: 16,
  },
  titleText: {
    flex: 1,
    fontSize: 40,
    fontWeight: 'bold',
    color: t.text,
    paddingLeft: 8,
  },
  menuButton: {
    width: 44,
    height: 44,
    justifyContent: 'center',
    alignItems: 'center',
    marginLeft: 8,
  },
  menuBar: {
    width: 26,
    height: 3,
    borderRadius: 1.5,
    backgroundColor: t.text,
    marginVertical: 3,
  },
  mutedText: {
    color: t.muted,
  },
  mapImage: {
    width: '100%',
    height: '100%',
    borderRadius: 24,
  },
  mapOverlay: {
    ...StyleSheet.absoluteFill,
    justifyContent: 'center',
    alignItems: 'center',
    borderRadius: 24,
  },
  mapFallback: {
    backgroundColor: t.surface,
    paddingHorizontal: 24,
  },
  mapFallbackTitle: {
    color: t.text,
    fontSize: 16,
    fontWeight: 'bold',
    marginBottom: 4,
  },
  mapFallbackCoords: {
    color: t.accent,
    fontSize: 14,
    marginTop: 6,
  },
  fixedLine: {
    // Fixed line box: Arabic and other scripts render taller than Latin text and would shift the screen.
    lineHeight: 30,
    height: 30,
  },
  mapChips: {
    position: 'absolute',
    top: 12,
    left: 12,
    right: 12,
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  mapChip: {
    backgroundColor: 'rgba(17,17,17,0.85)',
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  mapChipWarn: {
    color: t.warn,
    fontSize: 12,
    fontWeight: 'bold',
  },
  saveHint: {
    color: '#0d3d0d',
    fontSize: 12,
    marginTop: 4,
  },
  textPadded: {
    fontSize: 20,
    color: t.text,
    paddingLeft: 8,
    paddingRight: 8,
  },
  buttonText: {
    fontSize: 18,
  },
  subheading: {
    fontWeight: 'bold',
    paddingLeft: 8,
    marginTop: 16,
  },
  gmapsContainer: {
    marginTop: 16,
    margin: 8,
    height: 300,
    borderRadius: 24,
    borderWidth: 1,
    borderColor: t.border,
    backgroundColor: t.surface,
    justifyContent: 'center',
    alignItems: 'center',
  },
  saveButton: {
    marginTop: 8,
    margin: 8,
    height: 80,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: t.saveBorder,
    backgroundColor: '#66FF66',
    justifyContent: 'center',
    alignItems: 'center',
  },
  saveButtonDisabled: {
    borderColor: t.saveOffBorder,
    backgroundColor: t.saveOffBg,
  },
  saveButtonText: {
    color: '#003300',
    fontWeight: '900',
    letterSpacing: 6,
  },
  undoSaveButton: {
    marginTop: 8,
    margin: 8,
    height: 40,
    borderRadius: 8,
    borderWidth: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  undoSaveButtonText: {
    fontWeight: '900',
    letterSpacing: 6,
  },
  parkingInfoToggle: {
    marginTop: 8,
    marginHorizontal: 8,
    marginBottom: 8,
    height: 36,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: t.border,
    backgroundColor: t.surface,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
  },
  parkingInfoArrow: {
    color: t.text,
    fontSize: 14,
    marginRight: 8,
  },
  parkingInfoToggleText: {
    color: t.text,
    fontSize: 14,
    fontWeight: 'bold',
    flex: 1,
    textAlign: 'center',
    marginRight: 16,
    letterSpacing: 2,
  },
  parkingInfoRow: {
    marginTop: 4,
    marginHorizontal: 8,
    margin: 8,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    flexWrap: 'wrap',
  },
  parkingInfoInput: {
    color: t.text,
    fontSize: 14,
    borderWidth: 1,
    borderColor: t.border,
    backgroundColor: t.inputBg,
    borderRadius: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    marginRight: 16,
    width: 60,
    textAlign: 'center',
  },
  parkingInfoLabel: {
    color: t.text,
    fontSize: 14,
    marginRight: 6,
  },
  parkingInfoContainer: {
    marginHorizontal: 28,
    marginTop: -8,
    marginBottom: 8,
    backgroundColor: t.surfaceAlt,
    borderBottomLeftRadius: 8,
    borderBottomRightRadius: 8,
    borderWidth: 1,
    borderColor: t.border,
    borderTopWidth: 0,
    paddingVertical: 4,
  },

  // drawer
  drawerBackdrop: {
    ...StyleSheet.absoluteFill,
    backgroundColor: t.backdrop,
  },
  drawer: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    right: 0,
    backgroundColor: t.surface,
    borderLeftWidth: 1,
    borderLeftColor: t.divider,
    paddingHorizontal: 20,
    elevation: 16,
  },
  drawerHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 16,
    height: 44,
  },
  drawerTitle: {
    color: t.muted,
    fontSize: 13,
    fontWeight: '900',
    letterSpacing: 3,
    textTransform: 'uppercase',
  },
  drawerClose: {
    color: t.text,
    fontSize: 20,
  },
  drawerItem: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 16,
    borderBottomWidth: 1,
    borderBottomColor: t.divider,
  },
  drawerItemText: {
    color: t.text,
    fontSize: 19,
    fontWeight: 'bold',
  },
  drawerItemDetail: {
    color: t.muted,
    fontSize: 13,
    marginTop: 3,
  },
  drawerChevron: {
    color: t.muted,
    fontSize: 28,
    marginLeft: 12,
  },
  drawerFooter: {
    color: t.muted,
    fontSize: 12,
  },

  // pages
  pageHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
  pageBack: {
    color: t.text,
    fontSize: 17,
    fontWeight: 'bold',
    width: 70,
  },
  pageTitle: {
    color: t.text,
    fontSize: 20,
    fontWeight: 'bold',
  },
  pageHeaderSpacer: {
    width: 70,
  },
  pageContent: {
    paddingHorizontal: 16,
    paddingBottom: 24,
  },
  card: {
    backgroundColor: t.surfaceAlt,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: t.border,
  },
  historyEmpty: {
    fontSize: 15,
    textAlign: 'center',
    paddingVertical: 24,
  },
  historyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  historyRowDivider: {
    borderTopWidth: 1,
    borderTopColor: t.divider,
  },
  historyTime: {
    color: t.text,
    fontSize: 14,
  },
  historyAddress: {
    color: t.muted,
    fontSize: 12,
    marginTop: 2,
  },
  historyRemove: {
    color: t.muted,
    fontSize: 16,
    marginLeft: 14,
  },
  historyClear: {
    borderTopWidth: 1,
    borderTopColor: t.divider,
    paddingVertical: 12,
    alignItems: 'center',
  },
  historyClearText: {
    color: t.danger,
    fontSize: 12,
    fontWeight: '900',
    letterSpacing: 2,
  },
  historyRestore: {
    color: t.accent,
    fontSize: 12,
    fontWeight: '900',
    letterSpacing: 2,
    marginLeft: 12,
  },

  // settings
  settingLabel: {
    color: t.text,
    fontSize: 15,
    fontWeight: 'bold',
    marginTop: 14,
    marginBottom: 8,
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 8,
  },
  switchLabel: {
    color: t.text,
    fontSize: 15,
    fontWeight: 'bold',
  },
  aboutCard: {
    padding: 16,
  },
  aboutTitle: {
    color: t.text,
    fontSize: 17,
    fontWeight: 'bold',
    marginBottom: 2,
  },
  aboutText: {
    color: t.muted,
    fontSize: 13,
    marginTop: 10,
    lineHeight: 19,
  },
  link: {
    color: t.accent,
    textDecorationLine: 'underline',
  },
  sectionLabel: {
    color: t.muted,
    fontSize: 12,
    fontWeight: '900',
    letterSpacing: 2,
    marginTop: 24,
    marginBottom: 8,
  },
  segment: {
    flexDirection: 'row',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: t.border,
    backgroundColor: t.surface,
    overflow: 'hidden',
  },
  segmentOption: {
    flex: 1,
    paddingVertical: 12,
    alignItems: 'center',
  },
  segmentOptionSelected: {
    backgroundColor: t.accent,
  },
  segmentText: {
    color: t.text,
    fontSize: 14,
    fontWeight: 'bold',
  },
  segmentTextSelected: {
    color: '#ffffff',
  },
  settingHint: {
    color: t.muted,
    fontSize: 13,
    marginTop: 8,
  },
})

// Dark is the only theme.
const theme = DARK
const styles = makeStyles(theme)

function Segment<T extends string | number>({ options, value, onChange, label }: {
  options: { value: T, label: string }[],
  value: T,
  onChange: (value: T) => void,
  label: string,
}) {
  return (
    <View style={styles.segment}>
      {options.map(option => {
        const selected = option.value === value
        return (
          <TouchableOpacity
            key={String(option.value)}
            style={[styles.segmentOption, selected && styles.segmentOptionSelected]}
            onPress={() => onChange(option.value)}
            accessibilityRole="radio"
            accessibilityState={{ selected }}
            accessibilityLabel={`${label}: ${option.label}`}
          >
            <Text style={[styles.segmentText, selected && styles.segmentTextSelected]} numberOfLines={1} adjustsFontSizeToFit>{option.label}</Text>
          </TouchableOpacity>
        )
      })}
    </View>
  )
}

const SwitchRow = ({ label, hint, value, onChange }: { label: string, hint?: string, value: boolean, onChange: (value: boolean) => void }) => (
  <View style={styles.switchRow}>
    <View style={styles.flexShrink}>
      <Text style={styles.switchLabel}>{label}</Text>
      {hint ? <Text style={styles.settingHint}>{hint}</Text> : null}
    </View>
    <Switch
      value={value}
      onValueChange={onChange}
      trackColor={{ false: theme.divider, true: theme.accent }}
      thumbColor="#ffffff"
      accessibilityLabel={label}
    />
  </View>
)

export default App
