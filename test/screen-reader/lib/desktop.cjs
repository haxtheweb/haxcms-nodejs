"use strict";

// A desktop nobody can see, with a working accessibility bus and Orca on it.
// Everything runs in its own HOME and on its own D-Bus session, so it never
// touches the desktop of whoever runs it.

const { spawn, spawnSync } = require("child_process");
const fs = require("fs-extra");
const path = require("path");

const PACKAGES =
  "orca at-spi2-core dbus-x11 xvfb openbox xdotool speech-dispatcher speech-dispatcher-espeak-ng";
const ATSPI_LAUNCHERS = [
  "/usr/libexec/at-spi-bus-launcher",
  "/usr/lib/at-spi2-core/at-spi-bus-launcher",
];

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// With no sound card Orca blocks for good on its first word. This voice
// "speaks" by running `true`, so speech always finishes. Orca's debug file
// has the words.
const SPEECHD_CONF = `LogLevel 1
DefaultVolume 0
DefaultLanguage "en"
AddModule "silent" "sd_generic" "silent.conf"
DefaultModule silent
`;
const SILENT_VOICE = `GenericExecuteSynth "true"
GenericCmdDependency "true"
AddVoice "en" "MALE1" "silent"
DefaultVoice "silent"
GenericLanguage "en" "en" "utf-8"
`;

// Orca as it comes, except that it doesn't read each key back. What is heard
// is then all HAX, and an answer can't be mistaken for an echo.
const ORCA_SETTINGS = {
  general: {
    enableKeyEcho: false,
    profile: ["Default", "default"],
    startingProfile: ["Default", "default"],
  },
  profiles: {
    default: {
      profile: ["Default", "default"],
      pronunciations: {},
      keybindings: {},
    },
  },
  pronunciations: {},
  keybindings: {},
};

// Orca buffers its debug file and never flushes it, so the last thing it said
// stays out of the file until it says more: a heard phrase looks like silence.
// This starts the same Orca with that one file written line by line.
const START_ORCA = `
import builtins, runpy, sys
log, plain_open = sys.argv[1], builtins.open
def line_by_line(file, mode="r", buffering=-1, *args, **kwargs):
    return plain_open(file, mode, 1 if file == log else buffering, *args, **kwargs)
builtins.open = line_by_line
sys.argv = ["/usr/bin/orca", "--replace", "--debug-file=" + log]
runpy.run_path("/usr/bin/orca", run_name="__main__")
`;

// Orca needs the Python its gi module was built for. /usr/bin/python3 can
// point at another one, and CI images put a tool cache Python first.
const CAN_RUN_ORCA = `
import gi, orca
gi.require_version("Atspi", "2.0")
from gi.repository import Atspi
`;

function findOrcaPython() {
  const names = fs
    .readdirSync("/usr/bin")
    .filter((name) => /^python3(\.\d+)?$/.test(name))
    .sort();
  return names
    .map((name) => path.join("/usr/bin", name))
    .find(
      (python) =>
        spawnSync(python, ["-c", CAN_RUN_ORCA], {
          env: { PATH: "/usr/bin:/bin" },
        }).status === 0,
    );
}

function findTools() {
  const missing = [
    "Xvfb",
    "dbus-daemon",
    "openbox",
    "xdotool",
    "speech-dispatcher",
    "orca",
  ].filter((name) => !fs.existsSync(path.join("/usr/bin", name)));
  const launcher = ATSPI_LAUNCHERS.find((file) => fs.existsSync(file));
  if (!launcher) missing.push("at-spi-bus-launcher");
  const python = missing.includes("orca") ? null : findOrcaPython();
  if (!missing.includes("orca") && !python) {
    missing.push("a Python that can load gi");
  }
  if (missing.length) {
    throw new Error(
      `Missing ${missing.join(", ")}. On Ubuntu: sudo apt-get install -y ${PACKAGES}`,
    );
  }
  return { launcher, python };
}

// First line a process prints on `fd`, e.g. the display or bus address.
function firstLine(child, fd, name) {
  return new Promise((resolve, reject) => {
    let text = "";
    const timer = setTimeout(
      () => reject(new Error(`${name} did not start in 20 seconds`)),
      20000,
    );
    child.stdio[fd].on("data", (chunk) => {
      text += chunk;
      if (text.includes("\n")) {
        clearTimeout(timer);
        resolve(text.split("\n")[0].trim());
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`${name} stopped with code ${code}`));
    });
  });
}

async function startDesktop({ dir, width = 1400, height = 950 }) {
  const { launcher, python } = findTools();
  const home = path.join(dir, "home");
  const runtimeDir = path.join(dir, "run");
  const orcaLog = path.join(dir, "orca.log");
  const speechd = path.join(home, ".config", "speech-dispatcher");
  await fs.outputFile(path.join(speechd, "speechd.conf"), SPEECHD_CONF);
  await fs.outputFile(
    path.join(speechd, "modules", "silent.conf"),
    SILENT_VOICE,
  );
  await fs.outputJson(
    path.join(home, ".local", "share", "orca", "user-settings.conf"),
    ORCA_SETTINGS,
  );
  await fs.ensureDir(runtimeDir);
  await fs.chmod(runtimeDir, 0o700);

  const env = {
    PATH: "/usr/bin:/bin",
    LANG: "C.UTF-8",
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_RUNTIME_DIR: runtimeDir,
    GTK_MODULES: "gail:atk-bridge",
    NO_AT_BRIDGE: "0",
  };
  const children = [];
  const start = (command, args, stdio = "ignore") => {
    // its own process group: the accessibility bus starts a second D-Bus,
    // which would outlive it
    const child = spawn(command, args, { env, stdio, detached: true });
    child.on("error", () => {}); // reported by whoever waits on it
    children.push(child);
    return child;
  };
  const stop = async () => {
    for (const signal of ["SIGTERM", "SIGKILL"]) {
      for (const { pid } of [...children].reverse()) {
        try {
          process.kill(-pid, signal);
        } catch {
          // that group is gone already
        }
      }
      await wait(500);
    }
  };

  try {
    // Xvfb picks a free display number and says which
    const xvfb = start(
      "Xvfb",
      ["-displayfd", "3", "-screen", "0", `${width}x${height}x24`],
      ["ignore", "ignore", "ignore", "pipe"],
    );
    env.DISPLAY = `:${await firstLine(xvfb, 3, "Xvfb")}`;
    const bus = start(
      "dbus-daemon",
      ["--session", "--nofork", "--print-address"],
      ["ignore", "pipe", "ignore"],
    );
    env.DBUS_SESSION_BUS_ADDRESS = await firstLine(bus, 1, "D-Bus");
    start(launcher, ["--launch-immediately", "--screen-reader=1"]);
    start("openbox", []);
    start("speech-dispatcher", [
      "--run-single",
      "--timeout",
      "0",
      "--communication-method",
      "unix_socket",
      "--config-dir",
      speechd,
    ]);
    await wait(2000);
    const orca = start(python, ["-c", START_ORCA, orcaLog]);
    // it says "Screen reader on." when it is ready
    const ready = Date.now() + 30000;
    const log = () =>
      fs.existsSync(orcaLog) ? fs.readFileSync(orcaLog, "utf8") : "";
    while (!log().includes("SPEECH OUTPUT:")) {
      if (Date.now() > ready || orca.exitCode !== null) {
        throw new Error(`Orca did not start. Its log: ${orcaLog}`);
      }
      await wait(250);
    }
  } catch (error) {
    await stop();
    throw error;
  }
  return { env, orcaLog, width, height, stop };
}

module.exports = { startDesktop };
