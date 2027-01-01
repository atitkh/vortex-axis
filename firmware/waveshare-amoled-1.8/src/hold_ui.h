#pragma once

#include <Arduino.h>

// What a held recording puts on the screen: the time it has run, and a cancel cross the finger can slide onto.
// Shared by both boards (the 1.75 links to it). All coordinates are the screen's logical ones.
namespace holdui {

/** The top of the block, at the bottom of the screen: words keep above it while a recording is held. */
int top();
/** A hold began with the finger at (x, y). */
void start(int x, int y);
/** Where the finger is now. */
void finger(int x, int y);
/** Lifting now would throw the recording away. Never true while the cross is not on the screen. */
bool cancelling();
/** Draws the block, again only when it changed or is due. Call on each frame while it is wanted. */
void draw(uint32_t now, uint32_t elapsedMs);
/** The block is no longer on the screen (the hold ended, or something else took the screen). True if it was. */
bool hide();

}  // namespace holdui
