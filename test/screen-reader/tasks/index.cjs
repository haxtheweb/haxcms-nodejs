"use strict";

// The tasks from haxtheweb/issues#3562, in the order one sitting does them.
// Each is a list of steps (see doStep in ../lib/session.cjs) worked out by ear
// with `npm run sr:explore`, then written down so a script can repeat it.
//
// `says` and `never` are for what a person needs to hear, or must not have to
// sit through. Keep them to a few words that any screen reader would say.
// `done` looks at the saved files, so a task only counts as finished when it
// really happened. `setup` puts files in place before the first step, and
// `after` cleans up, however it went.

module.exports = [
  require("./sign-in.cjs"),
  require("./sites-fail.cjs"),
  require("./open-site.cjs"),
  require("./add-page.cjs"),
  require("./add-image.cjs"),
  require("./restore-edits.cjs"),
  require("./read-site.cjs"),
];
