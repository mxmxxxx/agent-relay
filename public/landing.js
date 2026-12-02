(() => {
  function openSavedWorkspace() {
    const hash = window.location.hash;
    if (!/^#(?:jobs|usage|agents|mail|approvals|collaboration(?:\/[^#]*)?)$/.test(hash)) return false;
    window.location.replace("/workbench" + window.location.search + hash);
    return true;
  }
  if (openSavedWorkspace()) return;
  window.addEventListener("hashchange", openSavedWorkspace);

  document.addEventListener("DOMContentLoaded", () => {
    document.getElementById("local-workbench").textContent = location.host;
    const button = document.getElementById("copy-commands");
    const commands = document.getElementById("commands");
    const status = document.getElementById("copy-status");
    button.hidden = false;
    button.addEventListener("click", async () => {
      status.textContent = "";
      try {
        await navigator.clipboard.writeText(commands.textContent);
        status.textContent = "启动命令已复制。";
      } catch {
        const range = document.createRange();
        range.selectNodeContents(commands);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        status.textContent = "命令已选中，请使用设备的复制功能。";
      }
    });
  }, {once: true});
})();
