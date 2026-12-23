// Long enough to skip a brief spike, which some browsers report when a context starts.
const RISE_HOLD_SEC = 1;
const FALL_HOLD_SEC = 5;

/**
 * Debounced estimate of the audio the browser's output still plays after a stream/clear.
 *
 * Times are AudioContext times, so a suspended context does not age a reading.
 */
export class OutputBufferEstimate {
  private readings: { latencyUs: number; atSec: number }[] = [];
  private estimateUs = 0;

  get us(): number {
    return this.estimateUs;
  }

  /** Take a latency reading. Returns whether the estimate changed. */
  add(latencyUs: number, atSec: number): boolean {
    this.readings.push({ latencyUs, atSec });
    // Audio buffered at the old latency has to play out before the estimate drops.
    const fallHoldSec = FALL_HOLD_SEC + this.estimateUs / 1_000_000;
    while (
      this.readings.length > 1 &&
      this.readings[1].atSec <= atSec - fallHoldSec
    )
      this.readings.shift();

    const previousUs = this.estimateUs;
    const heldUs = this.pickSince(atSec - RISE_HOLD_SEC, Math.min);
    const peakUs = this.pickSince(atSec - fallHoldSec, Math.max);
    if (heldUs !== null && heldUs > this.estimateUs) this.estimateUs = heldUs;
    else if (peakUs !== null && peakUs < this.estimateUs)
      this.estimateUs = peakUs;
    return this.estimateUs !== previousUs;
  }

  reset(): void {
    this.readings = [];
    this.estimateUs = 0;
  }

  /** Null while the readings do not reach back to sinceSec. */
  private pickSince(
    sinceSec: number,
    pick: (a: number, b: number) => number,
  ): number | null {
    let pickedUs: number | null = null;
    for (let i = this.readings.length - 1; i >= 0; i--) {
      const { latencyUs, atSec } = this.readings[i];
      pickedUs = pickedUs === null ? latencyUs : pick(pickedUs, latencyUs);
      if (atSec <= sinceSec) return pickedUs;
    }
    return null;
  }
}
