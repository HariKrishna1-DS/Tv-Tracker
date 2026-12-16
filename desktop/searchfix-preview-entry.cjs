// Use the normal vault unless the test harness supplied an isolated profile.
// The profile override prevents registering a temporary EXE at Windows startup.
process.env.DATATRACE_TEST_USER_DATA ||= require('node:path').join(require('electron').app.getPath('appData'),'DataTrace Studio');
require('./main.cjs');
