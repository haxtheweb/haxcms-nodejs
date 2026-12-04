/** Options for the development live-reload watcher, not the asset resolver. */
function getDevWatchOptions({
  linkedAssets = false,
  platform = process.platform,
} = {}) {
  return {
    ignoreInitial: true,
    // Workspace packages can contain large dependency trees and symlinks back
    // into the monorepo. Neither should be traversed for source live reload.
    ignored: /(?:^|[/\\])(?:node_modules|\.git|\.cache|coverage)(?:[/\\]|$)/,
    followSymlinks: !linkedAssets,
    // Chokidar 5 uses fs.watch on macOS. A linked monorepo can exhaust the
    // terminal's file-descriptor allowance even after dependencies are ignored.
    // Polling preserves live reload without one native watcher per file.
    usePolling: linkedAssets && platform === "darwin",
    interval: 1000,
    binaryInterval: 1000,
  };
}

module.exports = { getDevWatchOptions };
