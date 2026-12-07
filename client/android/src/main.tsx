import { platform } from "./platform";

const app = document.querySelector<HTMLDivElement>("#app");

if (app) {
  app.innerHTML = `
    <main style="font-family: system-ui, -apple-system, sans-serif; padding: 24px;">
      <h1 style="margin: 0 0 8px;">Keel</h1>
      <p style="margin: 0; color: #666;">Android shell baseline · ${platform.kind}</p>
    </main>
  `;
}
