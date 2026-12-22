---
name: film
description: How an OpenFilm film is made, and how to see it. Read it whole before you make or change a film, its film.html or its pages, and before you look at one.
---

# Making a film

## The project

A folder:
- `film.html`: the film. The person edits it in Studio at any moment: read it right before you change it, and change only what you mean to. Take a file out of it before you delete the file, so the film never points at one that is gone.
- Pages (`*.html`): pictures written as code, with the files they load by relative path.
- `assets/`: media files (video, pictures, sound). The person sees every one in Studio: keep only what the film can use, and delete the pieces you made them from.
- Files and folders starting with a dot (`.film`, `.git`) belong to the tools: leave them.

## Changing the film: use `openfilm edit`

Change the film through the edit service, not by writing HTML. Read the film first, then make one change or a batch of changes by clip id.

- Before changing, run `openfilm look --json`. Keep the `filmHash` and the `id` of every clip you will touch. `filmHash` is the film's full content hash; `filmRev` is for display only and never a commit guard.
- One change: use a subcommand. `openfilm edit move <id> --at <s> [--track <n>]` moves a clip (film seconds); `openfilm edit trim <id> [--start <s>] [--end <s>]` trims its source range (source seconds); `openfilm edit split <id> --at <s>` splits it at a film second; `openfilm edit remove <id>` removes it; `openfilm edit speed <id> <x>` and `openfilm edit volume <id> <x>` change its speed or level; `openfilm edit track <n> --lock` (or `--hide`, `--mute`) changes a track flag; `openfilm edit add <file>...` appends project files as before. `openfilm edit stash <id>` and `openfilm edit unstash <id>` move a clip to a hidden stash track and back. A track the person locked stays theirs: do not unlock it; ask them.
- A batch: write `ops.json` and run `openfilm edit apply ops.json --base-hash <filmHash> --json`. Use `--dry-run` first to see `diff`, `preserveHits` and whether the change needs confirmation; a dry run never writes. Give the batch an `--op-id` when you want a stable name.
- Controlled commits carry `--base-hash` with the full `filmHash` (`sha256:` and all 64 hex digits). Never guard a commit with `filmRev` or a shortened hash. `edit apply` requires `--base-hash`; when you run several batches in one turn, use the `filmHash` returned by the previous one.
- Exit status and what to do:
  - `0` done: read the returned `opId`, `changed[]` and any `warnings`.
  - `1` rejected: a locked track, an unreadable film, the host offline, or an operation that needs reconciliation. Do not retry blindly; fix the cause, or ask the person to unlock the track or bring Studio back.
  - `2` usage: wrong options or malformed ops. Fix the command or the ops JSON.
  - `3` the film changed since your `baseHash`, a guard failed, or a named clip is gone. Run `openfilm look --json` again, rebuild the ops or candidate on the new film, and commit against the new `filmHash`. Never replay stale ids.
  - `4` stop and show the error to the person, or follow the plan flow for a `preserve-hit`. This includes `needs-confirm` (show the person; once they confirm, rerun the same command with `--confirm <token>`), `over-budget`, and `undo-blocked`.
- Put the returned `opId` in your reply so the person can inspect or undo the change. Undo with `openfilm edit undo <opId>` (pass the current `--base-hash` when the command asks for it): it applies a typed inverse of that operation, keeps unrelated later edits, and may report `undo-blocked` with the objects and fields another change touched. `openfilm edit log` lists recorded operations.
- Hand-editing `film.html` is a fallback only when ops cannot express the change, such as adding a new `<style>` or changing caption styles. Read the file right before writing, change only what you mean to, and run `openfilm look` after. Never treat a hand edit as a controlled commit: it has no `opId`, CAS, idempotence or preserve check, and writes that bypass the service are marked `unmanaged`.

## film.html

    <!doctype html>
    <html>
    <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=1920, height=1080">
    <style>
      .card { object-fit: cover; border-radius: 24px; }
    </style>
    </head>
    <body>
    <section>
      <iframe src="title.html"></iframe>
      <img src="assets/logo.png#t=0,3" at="6" style="left: 1640px; top: 60px; width: 200px">
    </section>
    <section>
      <video src="assets/a.mp4#t=2,8" at="2" class="card" style="left: 160px; top: 90px; width: 1600px; height: 700px"></video>
    </section>
    <section>
      <audio src="assets/bed.mp3" volume="0.6"></audio>
    </section>
    </body>
    </html>

- The viewport is the film's frame, in CSS pixels; without it, 1920×1080.
- Each `<section>` is a track of clips that do not overlap; any clip goes on any track. The sections are the tracks as Studio's timeline shows them, top first: the first one's pictures are on top, so titles go before the footage they cover, and the background last. What a page does not paint is transparent; a moment with no clip is black.
- Put a new clip on a track that is free at its time and holds clips like it: titles with titles, footage with footage, sound with sound. Add a track only for a clip that must be over or under one already there at that time, and leave no track empty.
- A track the person `locked` is theirs: change nothing on it. A `hidden` track shows and plays nothing; a `muted` one plays no sound.
- A clip is an element: `<iframe>` a page, `<video>`, `<img>` a picture, `<audio>` a sound.
  - `src`: its file, relative to film.html. `#t=in,out` says which seconds of it play, `#t=in` to its end; without it, all of them. A picture, or a page without a `duration`, needs `#t=0,length`: how long it stays.
  - `at`: where it starts in the film, in seconds; without it, 0.
  - `left`, `top`, `width`, `height` in its `style` (px) and `rotate` (degrees, clockwise): where it sits. Without them, a video or picture is the stage, and a page is its own size, centered. With only `width` or `height`, the other keeps its proportions.
  - Its look is CSS, in `class` or `style`: a video or picture fits whole in its box unless you say otherwise (`object-fit: cover` crops it to the box).
  - It moves by CSS animation: `animation` in its `style`, its `@keyframes` in film.html's `<style>`. Its time starts at the clip's `at`. Move it with `translate` (px, or `vw`/`vh` of the stage), `scale` and `rotate`, never `transform`, `left` or `top`: these go on top of its box, about its center. `--clip-length` is how long the clip is (`4.2s`): time a way out from its end with it. For example a slow push in and a push out to the left:
    `<style>@keyframes push { from { scale: 1 } to { scale: 1.1 } } @keyframes out { to { translate: -100vw 0 } }</style>` … `style="animation: push var(--clip-length) linear both, out .5s ease-in calc(var(--clip-length) - .5s) both"`. Shots that follow one another go end to end on one track. A transition at a cut is each shot's way in and out on that same track. Only two clips that must show at once, one fading over the other, overlap on two tracks.
  - `speed` (video and sound): 0.1 to 100. The clip lasts `(out − in) / speed` seconds. To make it faster or slower, change `speed` only: never make the file again at another speed, nor move its `.vtt`'s times. Its words (the `.vtt` beside it) follow `speed` on their own.
  - `volume` (video and sound): 1 is the file's own level; `muted` silences it.
  - `id`: a name, unique in the film; without it, the file's name.
  - `overrides`: the person's changes made in Studio. Keep them as they are.
  - `size` (page): the px a page without its own `width` and `height` is laid out at; without it, the stage's. Studio sets it when the frame changes shape. Keep it as it is; remove it only when you lay the page out again for the new frame.
- Cut a long recording by trimming it: every clip of it is the same file with its own `#t=`. Never cut, crop or re-encode media into new files; CSS crops.

## A page

    <script type="module">
    window.film = {
      frame(t) { /* draw the whole picture at t seconds */ },
      duration: 6,                  // optional: the page's own length, in seconds
      ready: loadEverything(),      // optional: a Promise; drawing starts once it settles
      width: 480, height: 320,      // optional: a page that is only a part of the picture
    };
    </script>

**The one rule: the picture depends only on t.** The same t always draws the same picture, whatever was drawn before and in whatever order.

- One shot per page: a film of five shots is five pages cut together in film.html, so the person can trim, reorder and replace each one. What the pages share (fonts, colors, a logo) goes in a file they load.
- Studio edits elements, not pixels: make what the person may change a DOM element.
- Without `width` and `height`, a page is the size of the stage: lay it out for it. With them (a chart in a corner), it is that size, and its clip's style puts it in place.
- A page's t is its own time, starting at 0. Where it sits in the film, and for how long, is film.html's.
- The host calls `frame(t)`; a page never animates by itself (no animation loop, no autoplay).
- The picture is captured once `frame` returns, or once the Promise it returns resolves. Create a WebGL context with `preserveDrawingBuffer: true`.
- A page has no sound: every sound is a clip in film.html. A shot's sound effect goes at the film second it plays: the page clip's `at`, plus the page's t, less the clip's in point (a hit at t = 2 in a clip at 5 goes at 7). When you move the page clip, move its sounds with it.

The words of a sound or a video are a WebVTT beside it with the same name (`vo/1.wav` → `vo/1.vtt`): a cue per subtitle line, a timestamp tag at each word. When the first words timed this way come in, Studio adds a caption track of them to film.html by itself; never draw subtitles in a page.

## Pointing at the film

In the app the person points at the film in Studio, and you point back, with links to film.html: `film.html#s3` a clip by its `id`, `film.html#t=12.5` a moment, `film.html#t=12,16` a stretch, in seconds, and `film.html#t=12.5&xywh=640,200,320,180` a part of the picture then (x, y, width, height in the stage's pixels).

## Seeing it

Studio plays each change live, as it will be exported: render a video only when the person asks for a file.

`openfilm look`, in the film's folder: a contact sheet of the whole film with its sound, and a check that the same t draws the same picture. `look 4.5` is one frame at full size, `look 3-6` a stretch, `look 8.4-8.8 26.5` several moments in one sheet, `look assets/a.mp4` a media file. After a render, `look --full` watches every frame of the rendered film for white flashes, jumping frames, still pictures and black, and `look --loudness=-14` says how far the mix is from a delivery loudness. Reading a picture it saves shows it to you. Each look is a turn: look as closely as the work needs, one moment when one matters, several in one look when they can be judged together, and footage that speaks by its words (`get asr`) before its frames.

A film rendered for the person to publish is rendered with `--loudness=-14`, the loudness Studio exports and previews at, unless they ask for another (`-16` a podcast, `-23` broadcast).

A render that stopped on its own (a crash or the computer asleep) is resumed by running it again with the same options: it draws only what it had not finished. Cancelling on purpose clears its chunks.

## Reviewing changes

These are optional checks, not rules: choose what the scene and the person's goal need. Each says what is easy to miss and what the host can verify without your eyes or ears.

### Looking again after editing

Look again after every edit, at the moments around each change and not only at the whole film. When `openfilm trial` or `openfilm edit` returns a receipt, read `affectedRanges`, the changed tracks and clips, neighboring content references, sample targets and `nextActions`; they say which moments to look at and which can be sampled. For example, `openfilm task review run t17 --target candidate:cA --timeline 7.5:9.5 --json` records what was checked against a target version (`main`, `candidate:<id>` or `artifact:<id>`), and `openfilm task review status t17 --json` derives the task's review state. A check of one range or one version does not cover another: when a candidate is rebuilt or the film changes, review again.

Other commands may exist in managed projects: `openfilm context project` and `openfilm context material` for bounded context; `openfilm observe snapshot` and its siblings `openfilm observe uses`, `openfilm observe sources`, `openfilm observe window`, `openfilm observe sample` for read-only reads of the film, source mappings and windows; `openfilm trial` for candidates, local previews, comparison, commit and undo; `openfilm task` for `create`, `status`, `amend`, `resume`, `cancel`, `review` and `deliver`; and `openfilm experience find` / `openfilm experience show` for published local experience cards. Use them when they exist in the project; `openfilm look`, `openfilm edit` and `openfilm render` remain the base tools.

### Interviews, action continuity and sound-picture offset

- Compare the tail reaction of the person at the end of a cut with the preparation action at the start of the next shot. A cut can look clean at the seam and still chop a reaction, or start the next shot before it is ready.
- When you keep original sound, listen through the full sentence tail, not just up to the picture cut. The last word or breath often falls after the cut; check the sound under the next shot as well as the sound in the shot it came from.
- Common misses: judging only the middle of each shot; trimming to the visible gesture while the sentence is still finishing; moving a picture clip whose sound lives on another track and leaving the two offset. Counterexample: the picture cut lands after the person's smile, but the sentence's last word is still carried by the next shot's sound; trimming only the picture cuts the sentence off.
- What the host can verify: track changes, mute and hidden state, seam times in both source and film time, and protected objects (preserved audio ranges and files). Read `affectedRanges`, `nextActions` and `preserveHits` from `openfilm trial` / `openfilm edit` receipts; if a seam moves, check that picture and sound moved with it. Sample the seam with `openfilm observe window --timeline 8:11 --neighbors 1 --json` or `openfilm look 7.5-9.5`, and read the caption cues on both sides; one cue is not a sentence.

### Cross-segment reorder, subtitle rewrite and the delivery file

- View the context together: read the shots, captions and sound around a moved segment as one passage. Check negation ("not", "never", "no") and pronouns or anaphora ("he", "it", "this", "there"); a reorder or a shortened shot can change who or what a sentence points to.
- When subtitles grow (a rewrite, a translation or a longer line), look at the frame where they play: check wrapping, line breaks and clipping, not only the text. Re-read the neighboring cues so the sentence boundary still holds.
- For a delivery, observe the actual exported file, not the timeline or a partial preview: check that it decodes, check its real duration and specs, and confirm it matches the film version it was rendered from. `openfilm observe window --target artifact:<id> --timeline a:b --json` inspects a delivered artifact by id; `openfilm look --full` inspects a rendered film; `openfilm task review run t17 --target artifact:out1 --json` records the check. Counterexample: swapping two subtitle lines leaves the same words but turns a denial into a claim about someone else.
- What the host can verify: the text diff of the caption file, whether the output file decodes, its real duration and stream specs, and the artifact's film and dependency hashes. Timeline duration and a local preview are not proof of the delivered file.
