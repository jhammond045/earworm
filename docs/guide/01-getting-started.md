# Getting started

[Guide contents](README.md)

This chapter gets a sound out of Earworm in about two minutes, then walks the screen so the later chapters make sense.

## Your first sound in two minutes

1. Put on headphones.
2. Open <https://jhammond045.github.io/earworm/> in Chrome or Edge. The first visit reloads the page once by itself; that is expected.
3. A new song opens with a card that says **This song is empty. Start here.** Press **▶ Hear a demo song**. Earworm opens a short song (eight notes on a choir pad, with the click on) and plays it. The microphone stays off.
4. While it plays, open the **Preset** menu in the Sound panel on the right and pick **Glass**, then **Reed**. The melody changes sound as you pick.
5. Press **Space** to stop, and again to play. **▶ Play** in the transport does the same; it reads **■ Stop** while the song plays.
6. Press **Start your own song →** to go back to your empty song.

That is the whole loop of Earworm: a song made of layers, a sound on each layer, and one transport that plays it.

To sing into it, press **◉ Hum or sing a line** on the card and allow the microphone when the browser asks. The button now reads **◉ Hold here and hum**: hold it, hum a few notes after the count-in, and let go. Earworm places the notes and loops them back to you, then offers the next steps one at a time: **Quantize it →**, **Pick its sound →**, **Add a beat under it →**. Once a song has something in it the card is gone, and you hold **◉ Capture (hold)** at the top right (or hold the **C** key) instead. [Capturing your voice](02-capturing-your-voice.md) and the first tutorial, [Hum a melody into a synth line](tutorials/01-hum-a-melody.md), go through it step by step.

![The Learn dialog: nine lessons, the Melody, Beat and States demos, and a link to this guide](images/learn-laptop.webp)

![Learn on a phone](images/learn-phone.webp)

## The sound and the mic

Browsers do not let a page make sound or listen until you press something, so Earworm opens each when you first need it:

- **The sound** opens with the first press that makes any: Play, Space, a key in Perform, Capture, Record or Import. Nothing needs to be started first. The footer then says **Sound on**.
- **The mic** is off until you ask. **Mic** in the transport turns it on (the browser asks the first time) and reads **Mic on**; press it again to turn the mic off. Holding **Capture** with the mic off also turns it on, and the next hold records.

A connected MIDI device is named beside the Mic button. The footer says **Saved** when the song is stored in this browser.

## The screen

![Earworm on a laptop](images/overview-laptop.webp)

**The transport** runs across the top and is always there:

| Control | What it does |
| --- | --- |
| **File** and the song's name | Open, save, export. Press the name to rename the song. See [Saving, sharing and exporting](12-saving-sharing-exporting.md). |
| **‹  A 8 beats  ›** | The section you are looking at and its length. It is a menu of every section, with **+ Add a section** at the end; ‹ and › step to the previous or next one. |
| **BPM** and the position | The tempo of this section, and where the playhead is, as beat.16th like the grid's rows. |
| **▶ Play** | Play starts at the beginning of the section on screen. While the song plays the button reads **■ Stop**. Space does the same; Esc stops. |
| **Loop** | On: after the last section, start again at the first. New projects start with it on. |
| **Click** | The click on every beat. You hear it live only; it is never in a recording or an export. Its level, beats in a bar and sound are in **Setup**. |
| **↶ ↷** | Undo and redo. One history covers everything in the app, and it is saved with the project. |
| **Mic** | The microphone, on or off, as described above. |
| **Setup** | Mic timing, the click, the theme, and (under **For testing**) vowel bands and older test pages. |
| **Learn** | Numbered lessons, demo songs and the key list. A lesson or a demo takes the place of your song on screen; your song is kept, and the status line offers the way back. |
| **?** | The keyboard shortcuts. |

**The place bar** under it picks what fills the screen. **Track** is for making the song: layers on the left, the track in the middle, the sound on the right. **Perform** is for playing it: layers on the left and a play surface. On the right of the bar, **Into layer Melody** names the layer that **◉ Capture (hold)**, **● Record** and **Import audio** put a take on. Capture is held down while you sing; Record is pressed to start and again to stop.

**The monitor strip** shows the Klont (a glyph whose spikes follow brightness and grit, whose wobble follows motion and whose halo follows space), the live pitch ribbon that draws your voice while Capture is held, and a small meter per layer counting the voices sounding.

**The panels:**

- **Layers.** Each layer is one instrument. A circle is a melody, a square a beat, a diamond a texture. Pick one to work on it. Under the list are its name, how takes into it are read (Mono or Poly), and the section's settings.
- **Track.** The pattern grid (one column per layer, one row per 16th note), then the Feel and Meter rows (folded until you open them; Quantize opens Feel), then the timeline (the same section drawn in time), the morph markers and the automation lane.
- **Sound.** The selected layer's sound: **Simple** (preset, level, Tune, states, macros, gestures, kit slot, Influence), **Patch** (every knob of the patch) and **Mod** (modulation routes).

**The status line** at the bottom says what just happened ("Placed 10 notes on Melody."). After a take, a lesson or a demo, Earworm offers the next steps as buttons, such as **Quantize it →**: in a strip at the top of the track on a wide screen, in the status line on a phone.

On a narrower window the panels take turns: a tab bar at the bottom switches between **Layers**, **Track**, **Sound** and **Perform**. See [Phones and tablets](14-phones-and-tablets.md).

![The same app on a phone, with the dock at the bottom](images/overview-phone.webp)

## Words used in this guide

- **Song** or **project**: everything you are working on, saved under one name.
- **Section**: a part of the song (A, B, …) with its own length, tempo and repeat count.
- **Layer**: one instrument line. Melody and texture layers play notes; a beat layer plays hits on four kit slots (kick, snare, hat, open).
- **Clip**: what one layer plays in one section: its notes or hits, its take, and its automation.
- **Take**: a recording of your voice (or a file) placed on a clip. Earworm keeps the audio and reads notes or hits out of it.
- **State**: a full setting of a layer's sound. A layer can have up to eight and move between them.

Next: [Capturing your voice](02-capturing-your-voice.md).
