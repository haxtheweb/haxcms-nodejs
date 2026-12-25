# Screen reader tasks

HAXcms, driven by keyboard and heard through a real screen reader, with Chrome: [Orca](https://orca.gnome.org) on Ubuntu, [NVDA](https://www.nvaccess.org) on Windows. Plan and findings: [haxtheweb/issues#3562](https://github.com/haxtheweb/issues/issues/3562).

axe and the e2e tests check that names and roles are there. This checks what someone hears: that adding a block says so, that a save is confirmed, that the page behind a dialog stays quiet.

It finds faults. It can't tell you HAX is good to use with a screen reader; only people who use one can.

## Run it

On Ubuntu, once:

```bash
sudo apt-get install -y orca at-spi2-core dbus-x11 xvfb openbox xdotool speech-dispatcher speech-dispatcher-espeak-ng
```

On Windows, once, in Git Bash. [Guidepup](https://www.guidepup.dev) brings a portable NVDA and leaves an installed one alone:

```bash
mkdir -p ../guidepup && cd ../guidepup && npm init -y
npm install @guidepup/guidepup@0.40.0 @guidepup/setup@0.29.3
npx guidepup install nvda
cd - && export GUIDEPUP_DIR="$(cd ../guidepup && pwd -W)"
export PUPPETEER_EXECUTABLE_PATH="C:/Program Files/Google/Chrome/Application/chrome.exe"
```

Then:

```bash
npm run test:screen-reader                 # every task, about 9 minutes
npm run test:screen-reader -- add-page     # one task, and those it needs first
npm run test:screen-reader -- read-site    # a published site, as a visitor hears it
npm run test:screen-reader -- --check      # exit 1 on any finding
npm run test:screen-reader -- --webcomponents ../webcomponents
```

The last one uses the elements in a webcomponents checkout (run `yarn install` there first). Without it you hear the build committed in this repo, which can be a release behind.

On Ubuntu no monitor or sound card is needed, and it doesn't touch your own desktop: Orca runs on a virtual screen with its own home folder. On Windows it uses the desktop you are on, so leave the keyboard and mouse alone until it is done. HAXcms is the same throwaway install the e2e tests use. Never point this at a live site.

Results go to `test/screen-reader/results/` (git ignores it):

| File            | What's in it                                                               |
| --------------- | -------------------------------------------------------------------------- |
| `report.md`     | Finished or not, key presses, words heard, findings                        |
| `transcript.md` | Every phrase after every key, where focus was, and each live region change |
| `results.json`  | The same, for scripts                                                      |
| `<task>.png`    | The page, when a task lost its way                                         |

A missing phrase marked "HAX did put it in a live region" points at the screen reader. Without that note, HAX never said it.

Key presses and words heard matter as much as findings. A script sits through 400 words without complaint. A person doesn't.

## Work out a new task

```bash
npm run sr:explore
```

Type a key or text, one per line, and it prints what was spoken. Choose the next key **from the words alone**, without looking at the page or the code. `?` shows where focus really is and which live regions changed; save it for afterwards. This works the same for a person or an agent.

Then write the keys down in `tasks/`, add the file to `tasks/index.cjs`, and do it all twice more. A finding counts when it happens again.

```js
{ press: "Return", says: ["Page created"], never: ["false"] }
{ type: "Field trip" }
{ to: "Filter Blocks" }                    // Tab until that is heard
{ to: "Create a new page", by: "Down" }    // or another key
{ visit: "_sites/srtest/welcome" }         // open an address, signed out
{ reload: true }                           // leaving unsaved work behind
```

- Match a few key words. Orca, NVDA and VoiceOver each word the rest their own way.
- Use `to` instead of counting Tabs, so a new button doesn't break the task.
- Add `done()` to check the saved files. Hearing "saved" isn't proof.
- Add `setup()` to put pages or files in the test site first.

## How it fits together

| File                               | Job                                                                                  |
| ---------------------------------- | ------------------------------------------------------------------------------------ |
| `lib/desktop.cjs`                  | Virtual screen, accessibility bus, a silent voice, Orca                              |
| `lib/orca.cjs`                     | `press`, `type`, `spoken`, `settle`                                                  |
| `lib/windows.cjs`, `lib/nvda.cjs`  | The same two for NVDA on Windows                                                     |
| `lib/chrome.cjs`                   | Chrome, plus the focus and live region notes                                         |
| `lib/session.cjs`                  | Starts and stops it all, carries out a step                                          |
| `lib/speech.cjs`, `lib/report.cjs` | Reading, matching and reporting speech. Tested in `test/unit/screen-reader.test.cjs` |

Five things that took a while to learn:

- **Orca doesn't flush its debug file.** Its last words stay out of it until it says more, and look like silence. `desktop.cjs` starts it with that file written line by line.
- **A hidden Chrome is a silent one, in NVDA.** Puppeteer starts Chrome hidden on Windows. Keys and focus work, but every live region is left out. `chrome.cjs` starts it showing, and each sitting begins with a plain announcement that must be heard.
- **With no sound card, Orca stops for good on its first word.** The silent voice in `desktop.cjs` is why it doesn't.
- **Wait for Orca, not for a phrase.** The next key goes in once its log has been quiet for over a second. Any sooner and it lands on the wrong control.
- **Orca needs the system Python.** One from a CI tool cache can't load its libraries.

## On GitHub

[`screen-reader.yml`](../../.github/workflows/screen-reader.yml) runs on each release, by hand, and on PRs labeled `screen-reader`. It only reports: findings go in the job summary and don't fail the job. No AI is involved.
