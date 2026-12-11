// Beeper (PLAN-zxspectrum.md M12.1): the machine records (T, level) transitions
// of the speaker line; turning them into sound is the UI's job (Web Audio).
//
// Event model per ZOT spectrum-specs/beeper.md: the ULA does not generate
// periodic square waves — software toggles port FE bit 4, and the *transitions*
// are the sound. A tone's pitch is the toggle rate; silence is a stuck level.
// The machine side here is deliberately tiny: a level, a transition log the UI
// drains, and an optional live callback.

/** One speaker-line transition: at absolute T-state `t` the level became `level`. */
export interface BeeperTransition {
  t: number;
  level: boolean;
}

/** How many transitions to retain for a draining consumer before dropping the
 *  oldest (a UI that stops draining can't grow the log without bound). */
const MAX_TRANSITIONS = 8192;

export class Beeper48 {
  /** Current speaker level (the latched port FE bit 4). */
  speaker = false;

  private readonly log: BeeperTransition[] = [];

  /** Live hook, called after a transition is recorded (UI wires audio here). */
  onTransition: ((t: number, level: boolean) => void) | null = null;

  /**
   * Record the speaker line at absolute T. Only a *change* of level is a
   * transition (ZOT's event model); returns true when one was recorded.
   */
  noteSpeaker(t: number, level: boolean): boolean {
    if (level === this.speaker) return false;
    this.speaker = level;
    this.log.push({ t, level });
    if (this.log.length > MAX_TRANSITIONS) this.log.splice(0, this.log.length - MAX_TRANSITIONS);
    this.onTransition?.(t, level);
    return true;
  }

  /** Remove and return all transitions recorded so far (oldest first). */
  drainTransitions(): BeeperTransition[] {
    return this.log.splice(0, this.log.length);
  }

  reset(): void {
    this.speaker = false;
    this.log.length = 0;
  }
}