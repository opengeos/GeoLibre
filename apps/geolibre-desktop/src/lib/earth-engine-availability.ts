import { isEarthEngineAvailable } from "@geolibre/plugins/earth-engine-auth";

// Earth Engine sign-in needs the Rust loopback OAuth listener, which the Apple
// App Store builds compile out. The build flag and user agent inspected by the
// auth package are fixed for the session, so evaluate the policy once here.
// Keep this in a leaf module so command surfaces can share the gate without
// eagerly importing the Processing menu implementation.
export const EARTH_ENGINE_AVAILABLE = isEarthEngineAvailable();
