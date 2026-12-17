// Service Worker 只做一件事：接住手机系统分享过来的 POST 表单。
// 移动端没有扩展，"分享 -> 集锦" 就是最顺手的一键收藏入口。
// 注意：share_target 只对「已安装到主屏幕」的 PWA 生效，普通标签页访问不会触发。

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);

  if (event.request.method === "POST" && url.pathname === "/save") {
    event.respondWith((async () => {
      try {
        const form = await event.request.formData();
        const params = new URLSearchParams();
        for (const key of ["url", "text", "title"]) {
          const value = form.get(key);
          if (value) params.set(key, String(value));
        }
        return Response.redirect(
          new URL("/save?" + params.toString(), self.location.origin).toString(),
          303
        );
      } catch (e) {
        return Response.redirect(new URL("/save", self.location.origin).toString(), 303);
      }
    })());
  }
});