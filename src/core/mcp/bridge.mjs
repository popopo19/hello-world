// Runs inside the sandbox as the agent's MCP server and forwards to the app's socket.
import net from 'node:net';
const socket = net.connect(process.argv[2]);
socket.on('error', () => process.exit(1));
socket.on('close', () => process.exit(0));
process.stdin.pipe(socket);
socket.pipe(process.stdout);
