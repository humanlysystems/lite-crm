// The bookkeeping behind the save indicator, kept free of React so it can be tested on its own.
//
// Saves that overlap (a switch flipped twice quickly) form one group: the indicator settles only when the last of
// them lands, and it says Saved only if every save in the group succeeded. One failure anywhere in the group
// keeps the group failed, even if a later save in it succeeds, until a fresh group starts (a save begun while
// nothing is pending).

export type SettledSaveState = "saved" | "failed";

export class SaveGroup {
  private pendingCount = 0;
  private anyFailedInGroup = false;
  // Bumped by reset (the person moved to another page): saves started before it no longer report anything.
  private generation = 0;

  /**
   * Records a save starting. The returned function records how it ended, and gives the state the indicator
   * should settle on, or null while other saves in the group are still on their way (or after a reset).
   */
  start(): (succeeded: boolean) => SettledSaveState | null {
    if (this.pendingCount === 0) this.anyFailedInGroup = false;
    this.pendingCount += 1;
    const startedInGeneration = this.generation;
    return (succeeded) => {
      if (startedInGeneration !== this.generation) return null;
      this.pendingCount -= 1;
      if (!succeeded) this.anyFailedInGroup = true;
      if (this.pendingCount > 0) return null;
      return this.anyFailedInGroup ? "failed" : "saved";
    };
  }

  reset(): void {
    this.generation += 1;
    this.pendingCount = 0;
    this.anyFailedInGroup = false;
  }
}
