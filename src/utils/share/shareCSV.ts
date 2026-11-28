import { Share } from "react-native";
import { ShareFlipBase } from "./types";

export async function shareCSV(flip: ShareFlipBase) {
  // A cell that starts with = + - or @ is run as a formula by a spreadsheet, so a title written as one gets a
  // quote in front and is read as plain text.
  const escape = (v: string | null | undefined) => {
    const text = /^[=+\-@\t\r]/.test(v ?? "") ? `'${v}` : v ?? "";
    return `"${text.replace(/"/g, '""')}"`;
  };

  const csv =
    "Title,Buy,Sell,Profit,ROI,Confidence,Origin,Description,FlipScore,ProFlip,Image\n" +
    [
      escape(flip.title),
      flip.buyPrice,
      flip.sellPrice,
      flip.profit,
      flip.roi ?? "",
      flip.confidence ?? "",
      escape(flip.origin),
      escape(flip.description),
      flip.flipScore ?? "",
      flip.isProFlip ? "YES" : "NO",
      escape(flip.image),
    ].join(",");

  await Share.share({
    message: csv,
    title: "FlipPilot CSV Export",
  });
}
