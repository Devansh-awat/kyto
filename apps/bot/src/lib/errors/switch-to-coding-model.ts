/**
 * The running attempt is on Hack Club and the turn was just caught doing
 * coding work, which Hack Club's terms forbid on its shared key. The attempt
 * ends where its next request would have gone out, so a model that may code
 * (the person's own key, else kyto's Vercel gateway key) sends that request
 * instead, with every result so far in it.
 */
export class SwitchToCodingModelError extends Error {
  constructor() {
    super('Coding work: moving the turn onto a model that may code.');
    this.name = 'SwitchToCodingModelError';
  }
}
