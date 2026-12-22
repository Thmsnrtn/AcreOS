import { useEffect, useRef, useState } from "react";
import { Paperclip } from "lucide-react";

/**
 * A small preview of a picture the person has attached, drawn from the file
 * itself. The file's name is shown beside it, so the drawing is decorative. A
 * picture this browser cannot open shows a paperclip.
 */
export function AttachedPicture({ file }: { file: File }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [failed, setFailed] = useState(typeof createImageBitmap !== "function");

  useEffect(() => {
    if (typeof createImageBitmap !== "function") return;
    let current = true;
    setFailed(false);
    createImageBitmap(file)
      .then((picture) => {
        const size = canvas.current?.width ?? 0;
        if (current && picture.width > 0 && picture.height > 0) {
          // Fill the square, cropping the longer side evenly.
          const side = Math.min(picture.width, picture.height);
          const draw = canvas.current?.getContext("2d");
          draw?.clearRect(0, 0, size, size);
          draw?.drawImage(
            picture, (picture.width - side) / 2, (picture.height - side) / 2, side, side, 0, 0, size, size,
          );
        }
        picture.close();
      })
      .catch(() => {
        if (current) setFailed(true);
      });
    return () => {
      current = false;
    };
  }, [file]);

  if (failed) return <Paperclip className="w-3 h-3 text-muted-foreground" aria-hidden="true" />;
  return <canvas ref={canvas} width={48} height={48} className="w-6 h-6 rounded" aria-hidden="true" />;
}
