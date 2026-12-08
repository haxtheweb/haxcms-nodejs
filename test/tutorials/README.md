# Tutorial clips

Short HAX how-to videos recorded by a script against the real system, not by a person ([haxtheweb/issues#3474](https://github.com/haxtheweb/issues/issues/3474)).

```bash
npm run tutorials:record                       # every clip
npm run tutorials:record -- edit-a-page        # one clip
npm run tutorials:record -- edit-a-page --era egypt
```

Needs Chrome (the same one `npm run test:e2e` uses) and `ffmpeg` on the path.

## What a recording does

1. Boots an isolated HAXcms from this checkout with the e2e harness (`test/e2e/helpers`), signs in, creates a site and opens it in the editor. None of this is recorded.
2. Draws the **Future Traveler frame** over the page: a title card in the era's palette, then a caption bar along the bottom. The editor itself is the real, unstyled system.
3. Runs the clip's steps. Each one shows its caption, does its work and holds a moment.
4. Writes the clip to `test/tutorials/out/` (git ignores this folder; videos are never committed):
   - `<clip>.webm`, the video
   - `<clip>.vtt`, the same captions as WebVTT, one cue per step
   - `manifest.json`, the clip's era, when it was recorded and from which haxcms-nodejs commit

There's no voiceover. The captions say what's happening.

**The era** comes from the era contract registry in the committed webcomponents build (`hax-network-bar/lib/hax-future-traveler-registry.js`). It's picked at random unless `--era <id>` names one. The title card uses the era's name, date, phrase and palette, and the sample content is the era's own text.

**A clip that can't be recorded fails the run.** Every clip is also an end-to-end test of what it shows.

## Writing a clip

A clip is a file in `clips/`, named for its id:

```js
module.exports = {
  id: "edit-a-page", // kebab-case, matches the file name
  title: "Edit a page and save it", // on the title card
  kind: "feature", // "feature" (hand-written) or "element"
  // element: "video-player",         // for kind "element"
  steps: [
    {
      caption: "Select Edit to start changing this page",
      hold: 1500, // ms to hold after the step (default 1500)
      async run({ page, collector, era }) {
        /* drive the editor */
      },
    },
  ],
};
```

Find controls the way the e2e tests do: by role and accessible name, or by test ID when the name changes (`test/e2e/README.md`, "Finding controls"). `test/unit/tutorial-clips.test.cjs` checks every clip's shape and the captions in `npm test`, without a browser.

## Not here yet

- **Element clips generated from each element's `haxProperties`**: insert the element, then step through its settings.
- **Stale detection**: re-record when an element's render or API changes, compared against fixed test content rather than the random era content.
- **Upload to YouTube and publish to Learn**: blocked until YouTube's API compliance audit lets uploads go public. Replaced videos get deleted only after the new one is live.
