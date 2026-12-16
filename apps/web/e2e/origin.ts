export const webPort = Number(process.env.TEAMHUB_WEB_PORT || 5174);
export const apiPort = Number(process.env.TEAMHUB_API_PORT || 3001);
export const webOrigin = `http://127.0.0.1:${webPort}`;
export const apiOrigin = `http://127.0.0.1:${apiPort}`;
