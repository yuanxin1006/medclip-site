import type { Metadata } from "next";
import AuthProvider from "../components/auth/AuthProvider";
import PlatformHeader from "../components/platform/PlatformHeader";
import "./globals.css";
import "./design-tokens.css";
import "./design-system.css";

export const metadata: Metadata = {
  title: "MedClip Studio",
  description: "视频剪辑、音乐作品与 AI 歌曲创作平台。",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="zh-CN"><body className="medclip-app">
    {process.env.MEDCLIP_LOCAL_B2B_DIST_DIR === "1" &&
      <aside aria-label="本地测试环境" style={{ padding: "8px 16px", background: "#fff4d6", color: "#533700" }}>
        本地测试环境。豆包连接校验和画面描述均使用模拟响应，Key 保存在本机测试数据库。
      </aside>}
    <AuthProvider><PlatformHeader />{children}</AuthProvider>
  </body></html>;
}
