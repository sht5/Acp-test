// Run the server without Electron (open the printed URL in a browser).
// Useful for development and for headless testing.
import { startServer } from "./index.js";

const port = Number(process.env.PORT ?? 4317);
const srv = await startServer({ port, token: process.env.TOKEN || undefined });
console.log(`\nOpen: ${srv.url}\n`);
const stop = async () => {
  await srv.close();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
