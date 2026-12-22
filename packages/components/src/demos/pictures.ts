// Pictures drawn here, so the demos load nothing from anywhere.
const picture = (body: string) =>
  `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 420">${body}</svg>`)}`;

export const graph = picture(
  `<rect width="640" height="420" fill="#20202a"/><g fill="none" stroke-width="6" stroke-linecap="round"><path stroke="#9384ff" d="M80 330H560"/><path stroke="#4fae7b" d="M200 330C240 330 240 200 280 200H560"/><path stroke="#e8a03f" d="M340 200C370 200 370 90 400 90H500"/></g><g fill="#20202a" stroke-width="6"><circle cx="200" cy="330" r="13" stroke="#9384ff"/><circle cx="340" cy="200" r="13" stroke="#4fae7b"/><circle cx="500" cy="90" r="13" stroke="#e8a03f"/><circle cx="460" cy="330" r="13" stroke="#9384ff"/></g>`,
);

export const chart = picture(
  `<rect width="640" height="420" fill="#eceaf8"/><g fill="#6a55f5"><rect x="90" y="240" width="60" height="110" rx="8" opacity=".35"/><rect x="190" y="190" width="60" height="160" rx="8" opacity=".5"/><rect x="290" y="210" width="60" height="140" rx="8" opacity=".65"/><rect x="390" y="130" width="60" height="220" rx="8" opacity=".8"/><rect x="490" y="70" width="60" height="280" rx="8"/></g>`,
);
