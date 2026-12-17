import { Play } from "lucide-react";
import type { Presenter } from "@/types/presenter";

interface VideoWalkthroughProps {
  presenter: Presenter;
}

type Embed = { kind: "iframe"; src: string } | { kind: "file"; src: string };

/**
 * Turn a submitted video link into something we can embed.
 * Supports YouTube (incl. unlisted), Vimeo, Loom, Descript, HeyGen, Google Drive, and direct video files.
 */
function toEmbed(url: string): Embed | null {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^www\.|^m\./, "");

  if (host === "youtu.be") {
    const id = u.pathname.slice(1).split("/")[0];
    return id ? { kind: "iframe", src: `https://www.youtube-nocookie.com/embed/${id}?rel=0` } : null;
  }
  if (host === "youtube.com") {
    const id =
      u.searchParams.get("v") ??
      u.pathname.match(/^\/(?:shorts|embed|live)\/([^/?]+)/)?.[1];
    return id ? { kind: "iframe", src: `https://www.youtube-nocookie.com/embed/${id}?rel=0` } : null;
  }
  if (host === "vimeo.com") {
    const id = u.pathname.match(/^\/(\d+)/)?.[1];
    return id ? { kind: "iframe", src: `https://player.vimeo.com/video/${id}` } : null;
  }
  if (host === "loom.com") {
    const id = u.pathname.match(/^\/(?:share|embed)\/([a-zA-Z0-9]+)/)?.[1];
    return id ? { kind: "iframe", src: `https://www.loom.com/embed/${id}` } : null;
  }
  if (host === "share.descript.com") {
    const id = u.pathname.match(/^\/(?:view|embed)\/([a-zA-Z0-9]+)/)?.[1];
    return id ? { kind: "iframe", src: `https://share.descript.com/embed/${id}` } : null;
  }
  if (host === "app.heygen.com") {
    // Share links look like /videos/<title-slug>-<32 hex id> or /share/<id>
    const id = u.pathname.match(/^\/(?:videos|share|embeds?)\/(?:.*-)?([a-f0-9]{32})\/?$/i)?.[1];
    return id ? { kind: "iframe", src: `https://app.heygen.com/embeds/${id}` } : null;
  }
  if (host === "drive.google.com") {
    const id = u.pathname.match(/\/file\/d\/([^/]+)/)?.[1] ?? u.searchParams.get("id");
    return id ? { kind: "iframe", src: `https://drive.google.com/file/d/${id}/preview` } : null;
  }
  if (/\.(mp4|webm|mov)$/i.test(u.pathname) || url.startsWith("/")) {
    return { kind: "file", src: url };
  }
  return null;
}

export default function VideoWalkthrough({ presenter }: VideoWalkthroughProps) {
  const { project, name } = presenter;
  const firstName = name.split(" ")[0];
  const embed = project.videoUrl ? toEmbed(project.videoUrl) : null;
  const title = `${project.name} walkthrough by ${name}`;

  return (
    <section className="px-6 sm:px-10 lg:px-14 pt-10 pb-2" aria-label="Video walkthrough">
      <div className="kicker mb-6">Video Walkthrough</div>

      <div className="card p-2 overflow-hidden">
        <div
          className={`relative rounded-[calc(var(--radius-lg)-8px)] overflow-hidden bg-ink ${
            embed ? "aspect-video" : "aspect-[4/3] sm:aspect-video grid-texture"
          }`}
        >
          {embed?.kind === "iframe" && (
            <iframe
              src={embed.src}
              title={title}
              className="absolute inset-0 w-full h-full"
              allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; fullscreen"
              allowFullScreen
              loading="lazy"
            />
          )}

          {embed?.kind === "file" && (
            <video
              src={embed.src}
              title={title}
              className="absolute inset-0 w-full h-full object-contain"
              controls
              preload="metadata"
              playsInline
            />
          )}

          {!embed && (
            <div className="absolute inset-0 z-10 flex flex-col items-center justify-center text-center px-6">
              <div className="flex flex-col items-center">
                <div
                  className="flex items-center justify-center w-14 h-14 sm:w-16 sm:h-16 rounded-full border border-lime/40 bg-lime/10 mb-5"
                  aria-hidden="true"
                >
                  <Play className="w-6 h-6 sm:w-7 sm:h-7 text-lime translate-x-[2px]" strokeWidth={1.75} />
                </div>
                <p className="text-label text-lime mb-3">Coming soon</p>
                <p className="text-display text-paper text-xl sm:text-2xl mb-2">
                  Hear it from the builder
                </p>
                <p className="text-paper/65 text-sm sm:text-[0.9375rem] max-w-md leading-relaxed text-balance">
                  {firstName}&apos;s two-minute walkthrough of {project.name} will appear here.
                </p>
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
