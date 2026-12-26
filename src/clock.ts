/** Injectable clock so tests can fast-forward confirmation expiry and the order simulator. */
let offsetMs = 0;
export const now = () => Date.now() + offsetMs;
export const advanceClock = (ms: number) => { offsetMs += ms; };
export const resetClock = () => { offsetMs = 0; };
