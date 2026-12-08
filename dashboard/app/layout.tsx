import "./style.css";
export const metadata = { title: "DRACO · Screener" };
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header className="topbar">
          <div className="brand"><span className="logo">◆</span> DRACO</div>
          <nav className="app-nav" aria-label="Modules">
            <a className="app-nav-link" href="/">Dashboard</a>
            <a className="app-nav-link active" href="/screener" aria-current="page">Screener</a>
          </nav>
        </header>
        <div className="page-wrap">
          {children}
        </div>
      </body>
    </html>
  );
}
