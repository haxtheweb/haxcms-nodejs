const { Git } = require("git-interface");
const util = require("node:util");
const child_process = require("child_process");
const execFile = util.promisify(child_process.execFile);
class GitPlus extends Git {
  constructor(options) {
    super(options);
    this.cliVersion = options.cliVersion || null;
    // callers that already know the version pass it (HAXCMS.gitTest keeps it
    // for the process); only ask git when nobody has
    if (!this.cliVersion) {
      this.gitTest();
    }
  }
  async gitTest() {
    try {
      const { stdout } = await execFile("git", ["--version"]);
      this.cliVersion = stdout;
    } catch {
      this.cliVersion = null;
    }
  }
  async revert(count) {
    let counter = 0;
    // sanity check
    if (count < 1) {
      count = 1;
    }
    while (counter != count) {
      await this.gitExec("reset --hard HEAD~1");
      counter++;
    }
    return true;
  }
  gitExec(cmd) {
    if (this.cliVersion) {
      return super.gitExec(cmd);
    }
  }
  /**
   * haxtheweb/issues#3191: git-interface's commit() builds a string and its
   * gitExec() splits it, keeping the single quotes it wrapped the message in,
   * so every commit subject was stored as 'message' with literal quotes.
   * Pass the message as one argument instead: the subject is stored exactly
   * as given (so op-code prefixes parse cleanly) and a message can never be
   * split into extra git arguments.
   *
   * identity: GIT_AUTHOR_* / GIT_COMMITTER_* values for this one git process
   * (the placeholder HAXCMSSite.gitFallbackIdentity gives when none is
   * configured); never set on process.env, which every request shares.
   */
  commit(message, all = false, identity = null) {
    if (!this.cliVersion) {
      return undefined;
    }
    const args = ["commit", all ? "-am" : "-m", String(message)];
    const options = { cwd: this.dir };
    if (identity && Object.keys(identity).length > 0) {
      options.env = Object.assign({}, process.env, identity);
    }
    return new Promise((resolve, reject) => {
      child_process.execFile("git", args, options, (error, stdout, stderr) => {
        const out = String(stdout || "") + String(stderr || "");
        if (error) {
          reject(new Error(out || error.message));
          return;
        }
        resolve(out);
      });
    });
  }
}
module.exports = GitPlus;
