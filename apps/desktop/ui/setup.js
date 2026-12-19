// 本地首次运行页：只有这一页能调 save_gateway（capabilities/setup.json）。
const f = document.getElementById("f");
f.addEventListener("submit", async (e) => {
  e.preventDefault();
  document.getElementById("err").textContent = "";
  try {
    await window.__TAURI_INTERNALS__.invoke("save_gateway", { url: document.getElementById("url").value });
  } catch (err) {
    document.getElementById("err").textContent = String(err);
  }
});
