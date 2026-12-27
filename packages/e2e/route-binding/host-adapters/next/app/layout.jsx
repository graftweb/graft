import { Shell } from "./shell.jsx";

export default function RootLayout({ children }) {
  return (
    <html>
      <body>
        <Shell>{children}</Shell>
      </body>
    </html>
  );
}
