export const TRAVEL_SPEED_KMH = 25;
export const DISPATCH_MINUTES = 3;

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371, p = Math.PI / 180;
  const a = Math.sin(((lat2 - lat1) * p) / 2) ** 2 + Math.cos(lat1 * p) * Math.cos(lat2 * p) * Math.sin(((lng2 - lng1) * p) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
/** Rider travel time (minutes) for a distance: fixed dispatch time plus distance at city speed. */
export const travelMinutes = (km: number) => Math.ceil(DISPATCH_MINUTES + (km / TRAVEL_SPEED_KMH) * 60);
/** Delivery ETA = prep time + distance-based travel time (as specified in the dataset README). */
export const etaMinutes = (prepMinutes: number, km: number) => prepMinutes + travelMinutes(km);
