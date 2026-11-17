# RSVP Radio / TV

**ART. TECH. MUSIC.**

*An intelligent soundtrack for the house—curated by a DJ, run by a Raspberry Pi.*

DJing has never been just about choosing songs. It's knowing what a room needs, building energy, changing direction, and making those changes feel effortless. After more than twenty years behind the decks, I wanted to bring some of that thinking into my own living room.

So I built **RSVP Radio / TV**. It connects my Plex music and video library, Plexamp, a custom TV interface, and Philips Hue lighting into one automated experience. The room has a soundtrack, the screen has its own visual identity, and the system pays attention when the music isn't connecting.

**I curate the taste. RSVP handles the flow.**

![RSVP Radio / TV illustrated experience map](assets/rsvp-radio-experience-map.webp)

*An illustrated map of the experience: music, visual art, playlist intelligence, and lighting coordinated by one Raspberry Pi.*

## Walk into the room

The TV is the first thing you notice. Moving day or night artwork fills the background. The song title and album cover sit over it, with playback progress, an **Up Next** queue, the time, and the weather. It's a custom-designed music display, not a streaming app left open on the television.

The art changes with the actual sun, using local sunrise and civil dusk rather than arbitrary day/night hours. Even the transition has been designed: a soft, ten-second reveal moves between the visual worlds, while subtle water movement keeps the image alive.

Nearby, a Hue light drifts through colors pulled from the same visual world. It doesn't constantly flash or jump from red to blue on every kick drum. Most of the time, it just feels like the room has its own lighting designer.


## One evening, all working together

It's 4:50 PM. LOUNGE is still playing, but RSVP has started easing RAP into the next selections. Nothing is cut short. By 5:10, the handoff is complete.

Later, the sun goes down. The TV artwork changes with the actual light outside, and Hue slowly settles into the deeper nighttime palette. The music schedule and the visual clock are doing different jobs, but the room still feels coordinated.

Now it's RAP time and I skip two songs in the same lane. If the steering rules allow it, RSVP tries another RAP playlist from the ones I've already picked. Claude can help choose the lane, or the built-in fallback can handle it. When I switch to a music video, TV takes playback ownership; when it's finished, Radio gets it back.

I'm not running four apps to make that happen. That's the trick.

## Four moods. One continuous soundtrack.

RSVP programs the day around four musical worlds:

| Time | Programming |
| --- | --- |
| **4 AM – 10 AM** | **LOFI** — ease into the day |
| **10 AM – 5 PM** | **LOUNGE** — daytime, cooking, company, conversation |
| **5 PM – 11 PM** | **RAP** — turn the energy up |
| **11 PM – 4 AM** | **R&B** — bring it back down |

But 5:00 PM isn't a hard cut from LOUNGE to RAP. RSVP starts mixing the *probability of what plays next* ten minutes before a boundary, then gradually hands control to the incoming playlist over a **20-minute window**. A song or video already playing gets to finish.

The result is closer to a DJ programming an evening than an alarm clock changing playlists.

## The system has a memory

The intelligence starts with what actually happens in the room. RSVP records early skips, partial listens, and strong plays, giving each song a reputation over time. Fast skips count against a track; a good play can improve its standing. Repeatedly rejected tracks can lose rotation priority, and that reputation can be reflected in Plex star ratings. Tracks that reach the permanent-exile threshold stay exiled.

Playlist steering is a separate decision. When the skip and timing rules trigger a lane change, RSVP has two ways to choose among the playlists I've approved:

- **With optional Claude AI:** it picks one of the allowed sibling lanes.
- **Without AI:** a deterministic fallback makes the choice.

No model gets to invent playlists or redefine the music I want in the house. **I set the boundaries; RSVP reacts inside them.** That mix of behavioral feedback, automation, and narrowly scoped AI is what gives the system a memory without handing it the DJ booth.

## Radio, TV, and lighting know who's in charge

**Radio** controls the music through Plexamp. **TV** can take over for curated video programming. Both follow the same scheduling system, but they don't compete for playback: when TV owns the screen and media, Radio stands down. When TV finishes, control goes back to Radio. TV playlists also remember their positions rather than starting over each time.

**Lighting** has its own gentle rhythm. The Hue globe follows the day/night artwork with slow color changes and fades. A local audio analyzer reads the Pi's actual playback signal—not a microphone—and can add restrained brightness movement when the music hits. Color selection stays under RSVP's control.

And when I want a different atmosphere, I can choose a manual Hue scene without changing the music or TV artwork.

## Automation without babysitting

RSVP keeps track of the schedule, playlist transitions, playback ownership, lighting, skip history, and saved session state. The Raspberry Pi runs the decision-making; the television displays the result.

A local control panel, reachable from a phone or Mac, lets me pause automation, choose a mode, control TV playback, manage the light, inspect what's happening, and return to the regular schedule. A manual choice takes priority; the automation doesn't immediately snatch control back.

It also handles the less glamorous details that make the experience reliable: saving state safely, recovering playback ownership after restarts, retrying failed Hue changes, and keeping critical failures visible rather than silently pretending everything worked.

## What's running underneath

| Piece | Its job |
| --- | --- |
| **Raspberry Pi + Node.js** | The central clock, orchestration, controls, and state |
| **Plex + Plexamp** | Curated media catalog and music playback |
| **RSVP TV + Chromium** | Custom visual interface and video programming |
| **Intelligence modules** | Skip history, song reputation, session tracking, and playlist steering |
| **Claude (optional)** | Picks between allowed sibling playlist lanes when steering is triggered |
| **Philips Hue + audio analyzer** | Day/night ambience, manual scenes, and subtle audio-reactive brightness |

For the implementation details, see the [Pi deployment guide](docs/PI_DEPLOYMENT.md) and [Hue service contract](LIGHTS_SERVICE_CONTRACT.md).

## Why I built it

I've spent more than twenty years learning how small decisions—what to play, when to change direction, and when to leave a great moment alone—can shape an entire night. RSVP lets me put some of that instinct into my own home.

I still pick the records. I still decide what belongs on the screen and how the room should feel. The Pi takes care of the moving parts.

**The best part? I can put the headphones down, have people over, and just enjoy the room.**
