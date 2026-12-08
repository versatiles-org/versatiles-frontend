import { progress, PromiseFunction } from './async-progress';
import { frontendConfigs, sourceConfigs } from './config';
import { serveFrontends } from './server/serve';
import arg from 'arg';
import { resolve } from 'path';
import { readFileSync } from 'fs';
import { FileDBs } from './sources';
import { loadSources } from './pipeline';
import { getCommit, type BuildInfo } from './frontend/version-file';

// Disables ANSI color codes in progress output for simplicity in development environments.
//progress.disableAnsi();

// The root of the project, which holds the static sources in static/.
const projectFolder = resolve(import.meta.dirname, '..');

// parse arguments
const args = arg(
	{
		'--port': Number,
		'-p': '--port',
		'--local-proxy-port': Number,
		'-l': '--local-proxy-port',
		'--host': String,
	},
	{
		permissive: false,
		argv: process.argv.slice(2),
	}
);

// Frontend names may be given as arguments; without any, every frontend is served.
const names = args._.length > 0 ? args._ : frontendConfigs.map((config) => config.name);

const unknown = names.filter((name) => !frontendConfigs.some((config) => config.name === name));
if (unknown.length > 0) {
	console.error(`unknown frontend${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}`);
	console.error(`available: ${frontendConfigs.map((config) => config.name).join(', ')}`);
	process.exit(1);
}

// The file databases of all sources, shared by every frontend.
const fileDBs = new FileDBs();
progress.setHeader('Preparing Server');

// Loads every source into the file databases.
// Every source is loaded regardless of which frontends are served, so serving all of them
// costs little more than serving one: each Frontend is just a filter over the shared files.
await PromiseFunction.run(loadSources(fileDBs, sourceConfigs, resolve(projectFolder, 'static')));

// Indicates completion of the asset preparation stage.
progress.finish();

// One watcher covers every frontend, since they all read from the same file databases.
fileDBs.enterWatchMode();

// The frontends to serve, in the order they were named.
const configs = names.flatMap((name) => frontendConfigs.filter((config) => config.name === name));

// What the server runs from, for the version.json of each frontend. `built` is the start of the
// server, since nothing is built in development.
const build: BuildInfo = {
	version: (JSON.parse(readFileSync(resolve(projectFolder, 'package.json'), 'utf8')) as { version: string }).version,
	commit: getCommit(projectFolder),
	built: new Date().toISOString(),
};

// Loopback by default, so a development server is not published to the network.
const { landingPort, entries } = await serveFrontends(fileDBs, configs, {
	host: args['--host'] ?? '127.0.0.1',
	port: args['--port'] ?? 8080,
	proxy: [
		{
			from: '/tiles/',
			to: args['--local-proxy-port']
				? `http://localhost:${args['--local-proxy-port']}/tiles/`
				: 'https://tiles.versatiles.org/tiles/',
		},
	],
	onBusy: (busy) => console.log(`Port ${busy} is already in use, trying the next one.`),
	build,
});

const width = Math.max(...entries.map((entry) => entry.name.length));
console.log(`\nOverview:  http://localhost:${landingPort}/\n`);
for (const entry of entries) {
	console.log(`  ${entry.name.padEnd(width)}  http://localhost:${entry.port}/`);
}
console.log('');
