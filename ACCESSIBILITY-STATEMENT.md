# Accessibility Statement — haxtheweb/haxcms-nodejs

**Last updated:** December 2026  
**Contact:** hax@psu.edu  
**Standard:** WCAG 2.2 AA (since December 2026; previously WCAG 2.1 AA)

## Our Commitment

`haxcms-nodejs` is the Node.js HAXcms backend: it serves the HAX dashboard and editor, stores sites, and writes the published HTML that site visitors read. Accessibility is one of the HAX project pillars: **Accessible — built for everyone, by everyone.**

## What is in this repository

- **Server output this repository owns:** the HTML shell of every site page (the site's language on `<html lang>`, page title and description, canonical, alternate, previous and next links), the site and page exports (HTML, Markdown, PDF, DOCX, EPUB) and llms.txt.
- **The HAX dashboard, editor, themes and content elements** are built from [`haxtheweb/webcomponents`](https://github.com/haxtheweb/webcomponents) and shipped here unchanged. Their accessibility work and testing happen there; see its [accessibility statement](https://github.com/haxtheweb/webcomponents/blob/master/ACCESSIBILITY-STATEMENT.md).

## What we do

- The end-to-end suite (`test/e2e`) drives the real dashboard and editor in a headless browser; 27 of its 41 files also run axe (WCAG 2.0 / 2.1 / 2.2 A and AA, target size included) on the screens they open (create site, edit content, outline operations, page management, revisions, alt-text reports, SEO output and more). All 27 came back clean when the checks moved to 2.2 ([haxtheweb/issues#3522](https://github.com/haxtheweb/issues/issues/3522)).
- Behavior is kept identical with [`haxcms-php`](https://github.com/haxtheweb/haxcms-php), so a site is equally accessible on either backend.

## Known Limitations

- **Most axe checks in the end-to-end suite report but do not block.** The e2e job runs on every pull request, but only the alt-text reports screen (`alt-save-reports`) fails the run on a finding; the rest log critical and serious findings without failing.
- **The new WCAG 2.2 criteria no tool can check** (focus not obscured, dragging movements, consistent help, redundant entry, accessible authentication) have not had a recorded manual review of the server output. The dashboard and editor are covered by the [webcomponents statement](https://github.com/haxtheweb/webcomponents/blob/master/ACCESSIBILITY-STATEMENT.md).
- **Screen reader testing of the server output has not been recorded.** Reports from NVDA, JAWS, VoiceOver and TalkBack users are welcome.

## How You Can Help

- **Report accessibility issues** in the unified issue queue, [haxtheweb/issues](https://github.com/haxtheweb/issues/issues), or email hax@psu.edu.
- **Test with assistive technologies** (screen readers, keyboard-only navigation, high contrast modes) and share what you find.

## Support

- **Email:** hax@psu.edu
- **GitHub:** [haxtheweb/issues](https://github.com/haxtheweb/issues)
- **Discord:** [discord.gg/aCGxmRHEJP](https://discord.gg/aCGxmRHEJP) (#accessibility channel)

---

_This statement reflects our current status and commitments. As an evolving open source project, we acknowledge there is always more work to do to ensure accessibility for all users._
