#pragma once

// The CST9217 touch controller: taps, holds and swipes.

#include <Arduino.h>

namespace touch {

bool begin();

enum class Gesture { None, Tap, Hold, Swipe, Press, Release };

/**
 * What the finger just did, once, when it lifts: a tap (short, stays put), a hold (stays put for longer)
 * or a swipe (travels across the glass quickly). None otherwise.
 *
 * One thing comes while the finger is still down: Press, once, when it has rested in place for about 400 ms.
 * Calling claim() then makes the touch the caller's: it gives no tap, hold or swipe, only Release when it lifts.
 * Not claimed, the touch ends as it always did. Poll every frame or so; use either this or
 * tapped(), not both.
 */
Gesture poll();

/** Takes over the touch that is down (after Press): it will end in Release and nothing else. */
void claim();

/** Where the finger is now, in the panel's own coordinates. False, and nothing written, with no finger down. */
bool fingerPosition(int &x, int &y);

/** True once, when a finger touched down and lifted again without moving far or lingering. Poll every frame or so. */
bool tapped();

/** Where the last swipe started and ended, in the panel's own coordinates. */
void swipeEnds(int &x0, int &y0, int &x1, int &y1);

/** Where the last tap landed, in the panel's own coordinates (466 by 466, whatever the rotation). */
void tapPoint(int &x, int &y);
/** Milliseconds since a finger was last on the glass; UINT32_MAX if never. */
uint32_t idleMs();
/** Reads that worked and that failed since boot, for the log. */
/** Diagnostics: prints `reads` raw reports. */
void dump(Print &out, int reads);
void counts(uint32_t &good, uint32_t &bad);

}  // namespace touch
