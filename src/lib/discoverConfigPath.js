const fs = require('fs-extra');
const path = require('path');
let baseConfigPath = require('os').homedir();
// support for tmp in vercel
if (process.env.VERCEL_ENV) {
    baseConfigPath = "/tmp/";
}
// discover configuration based on path
// cascade is as follows
// - cwd path all the way back to root looking for _config or .haxcmsconfig directories,
//   skipping a site's own _config (a folder that also holds site.json)
// - home directory for .haxcmsconfig
// - none? then use the baked in fake one / default or create one on the fly for the user?
let cwdPathAry = process.cwd().split('/');
let foundConfig = null;
var discoverConfigPath = null;
// true only when this process made the home config folder just now (a fresh
// CLI run, e.g. a static host's build): its config.json is the server-setup
// boilerplate, which describes no real deployment
let createdOnTheFly = false;
while (!foundConfig && cwdPathAry.length > 0) {
    let configPathCheck = path.join(cwdPathAry.join('/'), '_config');
    // Security (haxtheweb/issues#3447): a _config beside a site.json is that
    // site's public config, which is committed, cloned and published. It is
    // never the HAXcms-level config, even when it carries .isHAXcmsConfig (a
    // cloned or imported site can), or the seeded admin credentials and every
    // private scope would be written into the site. Keep walking up; a
    // standalone site ends at the home directory below.
    const isSiteConfig = fs.pathExistsSync(path.join(cwdPathAry.join('/'), 'site.json'));
    // verify that a file called .isHAXcmsConfig exists so we know it's not something else claiming to be config
    if (!isSiteConfig && fs.pathExistsSync(configPathCheck) && fs.pathExistsSync(path.join(configPathCheck, '.isHAXcmsConfig'))) {
        foundConfig = configPathCheck;
    }
    // remove end so we can keep checking as we go
    cwdPathAry.pop();
}
// look in home directory if we found no project directory
// this can use the . config look up
if (!foundConfig && fs.pathExistsSync(path.join(baseConfigPath, '.haxcmsconfig')) && fs.pathExistsSync(path.join(baseConfigPath, '.haxcmsconfig', '.isHAXcmsConfig'))) {
    foundConfig = path.join(baseConfigPath, '.haxcmsconfig');
}

// found something, send it back up
if (foundConfig) {
    discoverConfigPath = foundConfig;
}
else {
    // didn't find anything, so we have to create something on the fly
    if (fs.pathExistsSync(baseConfigPath)) {
        try {
            const homeConfig = path.join(baseConfigPath, '.haxcmsconfig');
            // Security (SEC-DEPLOY): an EMPTY pre-created directory (a Docker
            // VOLUME / bind mount for persisting config + secrets) is
            // initialised in place; anything else still requires creating it
            // fresh so an unrelated non-empty folder is never adopted.
            if (!(fs.pathExistsSync(homeConfig) && fs.readdirSync(homeConfig).length === 0)) {
                fs.mkdirSync(homeConfig);
            }
            // touch empty file for there to be a config folder definition
            fs.createFileSync(path.join(homeConfig, '.isHAXcmsConfig'));
            fs.mkdirSync(path.join(homeConfig, 'tmp'));
            fs.mkdirSync(path.join(homeConfig, 'cache'));
            fs.mkdirSync(path.join(homeConfig, 'user'));
            fs.mkdirSync(path.join(homeConfig, 'user/files'));
            // user-level skeletons live here (writable from UI)
            fs.mkdirSync(path.join(homeConfig, 'user/skeletons'));
            // deployment-level skeleton overrides live here (mirrors PHP _config/skeletons)
            fs.mkdirSync(path.join(homeConfig, 'skeletons'));
            // settings directory for system-level feature flags (enabled blocks/themes/skeletons)
            fs.mkdirSync(path.join(homeConfig, 'settings'));
            fs.mkdirSync(path.join(homeConfig, 'node_modules'));
    
            fs.copyFileSync(path.join(__dirname, '/../boilerplate/systemsetup/config.json'), path.join(homeConfig, 'config.json'));
            fs.copyFileSync(path.join(__dirname, '/../boilerplate/systemsetup/my-custom-elements.js'), path.join(homeConfig, 'my-custom-elements.js'));
            fs.copyFileSync(path.join(__dirname, '/../boilerplate/systemsetup/userData.json'), path.join(homeConfig, 'userData.json'));
            // just for platform consistency, this makes no sense at face value
            fs.copyFileSync(path.join(__dirname, '/../boilerplate/systemsetup/config.php'), path.join(homeConfig, 'config.php'));
            fs.copyFileSync(path.join(__dirname, '/../boilerplate/systemsetup/.htaccess'), path.join(homeConfig, '.htaccess'));
            // the boilerplate ships this as a dotfile; the old name without the dot
            // threw ENOENT, which fell through to the 'epic fail' branch below and
            // put credentials inside the installed package (lost on every update)
            fs.copyFileSync(path.join(__dirname, '/../boilerplate/systemsetup/.user-files-htaccess'), path.join(homeConfig, 'user/files/.htaccess'));
            // now we can declare that we have a path
            discoverConfigPath = path.join(baseConfigPath, '.haxcmsconfig');
            createdOnTheFly = true;    
        }
        catch {
            // epic fail
            discoverConfigPath = path.join(__dirname, '/../boilerplate/systemsetup/');
        }
    }
}
// nothing found and nowhere to create one (the home directory does not
// exist): say so, instead of failing below with a null path
if (!discoverConfigPath) {
    throw new Error(`HAXcms could not find or create a config directory: no _config in ${process.cwd()} or its parents, and the home directory ${baseConfigPath} does not exist. Set HOME to an existing directory or create a _config directory.`);
}
// ensure tmp is there
if (!fs.pathExistsSync(path.join(discoverConfigPath, 'tmp/'))) {
    fs.mkdirSync(path.join(discoverConfigPath, 'tmp/'));
}
// ensure settings exists for new and legacy config directories
if (!fs.pathExistsSync(path.join(discoverConfigPath, 'settings/'))) {
    fs.mkdirSync(path.join(discoverConfigPath, 'settings/'));
}
// true when no _config was found above the working directory, so this is the
// home folder's config (or the packaged one, when no home folder can be made)
const isFallbackConfig = [
    path.join(baseConfigPath, '.haxcmsconfig'),
    path.join(__dirname, '/../boilerplate/systemsetup/'),
].some((folder) => path.resolve(folder) === path.resolve(discoverConfigPath));
module.exports = { discoverConfigPath, createdOnTheFly, isFallbackConfig };
