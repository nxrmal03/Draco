import "./style.css";
export const metadata = { title: "Swing Trading Screener" };
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header>
          <b>Swing Trading Screener</b>
          <small>NSE F&amp;O</small>
        </header>
        <main>{children}</main>
      </body>
    </html>
  );
}
