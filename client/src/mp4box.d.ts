declare module 'mp4box' {
  export interface MP4ArrayBuffer extends ArrayBuffer {
    fileStart: number;
  }

  export interface MP4Track {
    codec?: string;
    track_width?: number;
    track_height?: number;
    video?: {
      width?: number;
      height?: number;
    };
  }

  export interface MP4Info {
    timescale: number;
    duration: number;
    isFragmented?: boolean;
    videoTracks: MP4Track[];
    audioTracks: MP4Track[];
  }

  export interface MP4File {
    onError: ((error: unknown) => void) | null;
    onReady: ((info: MP4Info) => void) | null;
    appendBuffer(data: MP4ArrayBuffer): number;
    flush(): void;
  }

  export function createFile(): MP4File;
}
