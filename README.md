# RSVP Radio / TV

![Raspberry Pi](https://img.shields.io/badge/Raspberry%20Pi-A22846?style=flat) ![Node.js](https://img.shields.io/badge/Node.js-357A38?style=flat) ![Plex](https://img.shields.io/badge/Plex-805700?style=flat) ![Plexamp](https://img.shields.io/badge/Plexamp-383838?style=flat) ![Philips Hue](https://img.shields.io/badge/Philips%20Hue-334C93?style=flat) ![Python](https://img.shields.io/badge/Python-376B95?style=flat) ![JavaScript](https://img.shields.io/badge/JavaScript-665B11?style=flat)

**ART. TECH. MUSIC.**

*Curated by a DJ. Powered by technology. Built for the culture.*

> “RSVP radio should feel like a cd that you burned on your best friends computer but you can’t get rid of cause every song is your favorite”

That's the feeling I'm chasing with **RSVP Radio / TV**, a DJ intelligence system built around my own music and video collection. My test is simple. Can you look up four hours later and realize you haven't reached for the skip button once?

**I curate the taste. RSVP handles the flow.**

![Illustrated map of RSVP Radio and TV connecting Plex, the Raspberry Pi, the display, and Philips Hue lighting](https://raw.githubusercontent.com/JNHolman/rsvp-radio/main/assets/rsvp-radio-experience-map.webp)

## What makes RSVP different

- **DJ-driven programming.** A record's place in the set depends on the energy and feel of the songs around it.
- **Two programming clocks.** Radio and TV can take the same evening in different musical directions.
- **Recording history.** Recent plays help reduce repeats across overlapping playlists.
- **A personal collection.** I own the media and choose which recordings belong.
- **A room that changes with the day.** Artwork and lighting follow the local sun while the music follows the station schedule.
- **Human control.** I set the programming boundaries and can take over from my phone. Optional AI assistance stays within my approved playlists.

## Why I built it

This started on a Wednesday afternoon with an idea for better house parties. I'd built an app before that let people tune in to my live club sets. This time I wanted to see how much of what I do behind the decks could carry over when I wasn't there to pick the next record.

One of my first questions was what should follow GloRilla. If the room is feeling Memphis, I might reach for Yo Gotti or Moneybagg Yo. An hour later, I might be working my way from party records through a groove that opens the door to R&B. After more than twenty years of DJing, I know how much those records in between matter.

I pictured a friend putting the station on at work and losing track of the afternoon, or a late-night drive from Cincinnati to Louisville with nobody reaching for the phone. The version running in my home brings that idea to life through two stations, a custom TV display, and lighting coordinated by a Raspberry Pi.

## Where I want to take it

Eventually, I'd like each listener to be able to pick up where they left off, even as their taste shifts from a week of R&B to a week of rap. Today, RSVP responds to playback history and skips on my stations. Individual listener profiles and listening away from home are still goals.

## The RSVP Standard

**Every record earns its place.**

Black music is the foundation of this collection. I look for the records that people carry with them, from a number-one R&B single to a Southern rap anthem that owned the clubs in one city. A family reunion, a neighborhood, or a Sunday cookout can tell you as much about a song's staying power as a chart position.

I want that moment when a record you forgot you loved comes on and you still know every word. That's why I consider each song individually. An established album cut can earn a spot alongside a major single. A remix gets its own place when the arrangement and its impact give it a life of its own.

## One collection. Two experiences.

**RSVP Radio** plays audio through Plexamp. Curated playlists, the time of day, and listening history shape what comes next. The TV shows the current record, album artwork, playback progress, and **Up Next**.

**RSVP TV** puts the videos front and center. It has its own programming clock and queue. When I switch to TV, Radio yields playback. When I leave TV mode, the system hands playback back to Radio.

> **About the code**
>
> This page describes my home setup. The [RSVP TV development branch](https://github.com/JNHolman/rsvp-radio/tree/fix/rsvp-pi-ai-tv-20261222) includes the adaptive TV schedule, overnight era rules, and remote described below. Those changes haven't all reached `main`. Some display customizations also live only on my Pi.

## Programming like a DJ

I ask two questions about a record. **How often should it play?** And **does it belong next?**

Rotation uses listening history to answer the first. Sequencing looks at the records around it to answer the second. A slow R&B song measured at 120 BPM might feel closer to 60. Where the information is available, RSVP TV considers that feel alongside tempo, energy, groove, genre, and era.

TV generally aims for **10–15 compatible videos** in one musical style. That's a guide. A crossover record can open the door from club rap to rhythmic R&B while the room still has energy.

## Intelligent automation

RSVP is designed to run throughout the day without constant human intervention.

The Raspberry Pi coordinates the work behind the scenes.

- **Programming.** Radio and TV follow their own schedules, plan upcoming selections, and ease between musical styles.
- **Rotation.** Listening history and skips help shape what plays next.
- **Playback.** When I switch stations, RSVP hands playback from one to the other.
- **Artwork and lighting.** Local sunrise and civil dusk guide the artwork transitions and Hue color changes.
- **Manual control.** I can choose a direction from my phone. When a timed override expires, automatic scheduling resumes.
- **Recovery.** RSVP saves session information to help restore playback after an interruption.

When I want to take control, I can. When I'm ready to step away, RSVP takes over again.

**The goal is to automate the work while preserving the judgment of a DJ.**

## The programming clocks

Both stations use local time. Each has its own way of moving through the day.

### Radio

| Time | Direction | Feel |
| --- | --- | --- |
| 4 AM – 10 AM | LOFI | A quiet start |
| 10 AM – 5 PM | LOUNGE | Working, cooking, and conversation |
| 5 PM – 11 PM | RAP | More energy for the evening |
| 11 PM – 4 AM | R&B | Winding down |

Ten minutes before a change, Radio starts giving the incoming style a greater chance of playing next. The handoff spans twenty minutes. The current song gets to finish.

### TV

| Time | Direction | How the music moves |
| --- | --- | --- |
| 4 AM – 10 AM | Morning Soul | Lounge into Soul Sessions and Grown & Smooth, with room for neo-soul |
| 10 AM – 4 PM | Day Party | Daytime R&B, cookout favorites, funk, Southern soul, and selected hip-hop throwbacks |
| 4 PM – 10 PM | Evening Party | Club rap and Game Night through crossover records toward uptempo R&B |
| 10 PM – 4 AM | After Hours | Rhythmic R&B gradually gives way to smoother grooves and slow jams |

From 10 PM to 4 AM, automatic TV programming requires a recording profile with a known era of **1990 or later**. A video already playing at 10 PM can finish. I can still choose an older video or deliberately take a playlist in another direction.

## Rotation, memory, and musical intelligence

RSVP uses recording identities and recent plays to reduce repeats across playlists. Alternate titles and edits can still slip through, so I review questionable matches when I maintain the library.

Radio and TV keep separate histories for individual Plex library entries. Early skips can add strikes, and two soft strikes add up to one full strike. Successful plays can improve an entry's standing until it reaches **five accumulated strikes**. At that point, the reputation system permanently excludes that entry from automatic rotation.

By default, two consecutive skips within ten minutes can prompt a change of musical direction. RSVP considers the available playlists and current programming conditions before switching. Radio can ask Claude to choose among playlists I've approved. A built-in fallback handles that choice when AI assistance is unavailable.

## The visual experience

The TV artwork follows local sunrise and civil dusk. A gradual reveal moves from the sky through the skyline to the waterfront. Subtle movement in the water keeps the scene alive. The time, weather, and upcoming music are visible at a glance.

| Day | Night |
| --- | --- |
| ![Daytime Radio preview with Tamia playing over the sunlit waterfront](assets/screenshots/day.webp) | ![Nighttime Radio preview with Tevin Campbell playing over the illuminated skyline](assets/screenshots/night.webp) |

*RSVP Radio previews using the real interface with sample playback, time, and weather data.*

In video mode, the player preserves the picture's proportions. My Pi also uses a softly blurred background to fill the space beside some narrower videos. That customization is specific to my installation.

## Lighting and atmosphere

Philips Hue draws colors from the day and night artwork and moves gradually between them. I can also choose a lighting scene independently of the music.

In my current setup, the audio analyzer measures the Pi's playback signal for monitoring. The lighting runs independently, so a heavy bass line leaves the room's brightness steady.

## The remote

From a phone, tablet, or computer on the home network, I can switch stations, control playback, see what's coming up, select a video playlist, and adjust the lights.

When I choose a supported playlist in adaptive TV mode, that choice can guide the next **four hours**. I can return to the automatic schedule sooner.

<img src="assets/screenshots/remote.webp" width="360" alt="RSVP Remote with TV controls and four upcoming videos">

*The mobile remote showing a snapshot of the TV queue.*

## An evening with RSVP

People start arriving while Radio is playing lounge records. At 4:50 PM, Radio starts considering rap records for the next selection. A little later, I switch to TV from my phone. Someone recognizes the opening shot of a video and starts singing before the first verse.

As the sun sets, the artwork changes and the lighting settles into its nighttime palette while the music keeps building toward the evening's peak. A run of Southern rap leads into crossover records, then uptempo R&B. After ten, the room gradually settles into slow jams.

I'm on the couch with everybody else.

## Library and catalog management

I use separate tools to compare my Plex catalog with the files I own. I check artist credits, titles, original release years, and alternate spellings before treating two entries as different songs. When the labels leave room for doubt, I compare metadata and audio or listen myself.

For the vocal collection, I favor one full-length explicit original and use a clean version when I can't verify an explicit copy. I keep instrumentals, acapellas, DJ intros, transitions, and shortened edits out of that rotation. I preserve the source files and use simple names such as `Artist - Title.ext` for prepared copies.

These are curation decisions I make before a recording enters rotation.

## Architecture and technology

| Component | Role |
| --- | --- |
| **Raspberry Pi, Node.js, and systemd** | Scheduling, playback coordination, saved state, and service recovery |
| **Plex Media Server and Plexamp** | Personal media catalog and Radio playback |
| **Chromium, JavaScript, HTML, and CSS** | Television display, video playback, and remote |
| **Programming modules** | Recording history, scoring, sequencing, and queue planning |
| **Claude, optional** | Playlist selection within approved choices |
| **Philips Hue** | Automated color transitions and manual scenes |
| **Python audio analyzer** | Local playback measurements |
| **FFprobe** | Metadata inspection during music ingestion |

I also use FFmpeg separately for media preparation. My music library, credentials, and personal listening history stay outside the repository.

## Reliability and development

I check natural transitions against **Up Next**, listen across schedule changes, and watch how the system responds to skips, manual choices, and handoffs between stations. The [development branch workflow](https://github.com/JNHolman/rsvp-radio/blob/fix/rsvp-pi-ai-tv-20261222/.github/workflows/rsvp-reliability-isolated.yml) runs automated checks on pushes to that branch.

The most important test is still listening. A queue can play exactly what it promised and still choose the wrong song for the room.

For setup details on that branch, see the [Pi deployment guide](https://github.com/JNHolman/rsvp-radio/blob/fix/rsvp-pi-ai-tv-20261222/docs/PI_DEPLOYMENT.md) and [Hue service contract](https://github.com/JNHolman/rsvp-radio/blob/fix/rsvp-pi-ai-tv-20261222/LIGHTS_SERVICE_CONTRACT.md).

## About the creator

**Created by DJ Infamous One**

RSVP brings together three things I've spent years working on — art, technology, and music. I still pick the records and decide how I want the room to feel. The best part is getting to put the headphones down and enjoy it with everyone else.
