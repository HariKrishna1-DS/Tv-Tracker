const {spawn}=require('node:child_process');
const {join}=require('node:path');
const env={...process.env};
delete env.ELECTRON_RUN_AS_NODE;
const child=spawn(require('../desktop/node_modules/electron'),[join(__dirname,'main.mjs'),...process.argv.slice(2)],{env,stdio:'inherit'});
child.on('exit',code=>process.exitCode=code??1);
