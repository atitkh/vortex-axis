#include "hold_ui.h"

#include <esp_heap_caps.h>

#include "display.h"

// The same distance from the bottom as the battery mark, which makes way while this shows.
#ifndef BATTERY_GLYPH_BOTTOM
#define BATTERY_GLYPH_BOTTOM 14
#endif

namespace holdui {
namespace {

const int W = 120, H = 80;
const int TIME_H = 28;               // the rows the time is written in
const int CROSS_Y = 54;              // the circle's centre, from the block's top
const float RADIUS = 23, ARM = 8;    // the circle, and half the cross's width
const int HIT_X = 64, HIT_UP = 40;   // generous: this far each side of the centre and above it, and down to the edge
const int MOVED = 30;                // a finger resting where the hold began is never on the cross
const uint32_t REDRAW_MS = 300;      // the edge glow or the face may have gone over it

const uint16_t TIME_COLOR = 0xBDF7, RING = 0x8410, FILL = 0xD186, WHITE = 0xFFFF;

uint16_t *block = nullptr;
bool shown = false, on = false, startedInside = false, left = false;
bool drawnOn = false;
uint32_t drawnSeconds = 0, drawnAt = 0, drawnClears = 0;
int fromX = 0, fromY = 0;

int blockX() { return ((display::width() - W) / 2) & ~1; }

bool inside(int x, int y) {
    return abs(x - display::width() / 2) <= HIT_X && y >= top() + CROSS_Y - HIT_UP;
}

uint16_t shade(uint16_t c, float a) {
    return (uint16_t)(((int)((c >> 11) * a + 0.5f) << 11) | ((int)(((c >> 5) & 63) * a + 0.5f) << 5) | (int)((c & 31) * a + 0.5f));
}

// A circle with the cross in it: a grey ring and cross, or filled red with a white cross under the finger.
void cross() {
    const float cx = (W - 1) / 2.0f, cy = CROSS_Y;
    for (int j = TIME_H; j < H; j++)
        for (int i = 0; i < W; i++) {
            const float dx = i - cx, dy = j - cy, d = sqrtf(dx * dx + dy * dy);
            const float disc = constrain(RADIUS + 0.5f - d, 0.0f, 1.0f);
            if (disc <= 0.0f) continue;
            // How far from the two strokes of the X.
            const float u = fabsf(dx + dy) * 0.7071f, v = fabsf(dx - dy) * 0.7071f;
            const float stroke = max(constrain(2.2f - u, 0.0f, 1.0f) * constrain(ARM * 1.41f - v, 0.0f, 1.0f),
                                     constrain(2.2f - v, 0.0f, 1.0f) * constrain(ARM * 1.41f - u, 0.0f, 1.0f));
            uint16_t color;
            if (on) color = stroke > 0.5f ? WHITE : shade(FILL, disc);
            else color = shade(RING, max(stroke, min(disc, constrain(d - (RADIUS - 2.0f), 0.0f, 1.0f))));
            block[j * W + i] = color;
        }
}

}  // namespace

int top() { return (display::height() - H - BATTERY_GLYPH_BOTTOM) & ~1; }

void start(int x, int y) {
    fromX = x, fromY = y;
    startedInside = inside(x, y);
    on = left = false;
}

void finger(int x, int y) {
    const bool in = inside(x, y);
    if (!in) left = true;
    // It has to have moved onto the cross; one that began on it has to go away first.
    on = shown && in && (!startedInside || left) && max(abs(x - fromX), abs(y - fromY)) > MOVED;
}

bool cancelling() { return shown && on; }

void draw(uint32_t now, uint32_t elapsedMs) {
    if (!block) block = (uint16_t *)heap_caps_malloc(W * H * 2, MALLOC_CAP_SPIRAM);
    if (!block) return;
    const uint32_t seconds = elapsedMs / 1000;
    if (shown && on == drawnOn && seconds == drawnSeconds && display::clears() == drawnClears && now - drawnAt < REDRAW_MS) return;
    // Words from before may be under the block and below it.
    if (!shown || display::clears() != drawnClears) display::clearBand(top(), display::height() - top());
    memset(block, 0, W * H * 2);
    char time[12];
    snprintf(time, sizeof time, "%lu:%02lu", (unsigned long)(seconds / 60), (unsigned long)(seconds % 60));
    display::textInto(block, W, TIME_H, (W - display::textWidth(2, time)) / 2, 2, TIME_COLOR, time);
    cross();
    display::blitRect(blockX(), top(), W, H, block);
    shown = true;
    drawnOn = on;
    drawnSeconds = seconds;
    drawnAt = now;
    drawnClears = display::clears();
}

bool hide() {
    const bool was = shown;
    shown = on = false;
    return was;
}

}  // namespace holdui
