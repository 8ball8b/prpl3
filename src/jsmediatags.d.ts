declare module "jsmediatags/build2/jsmediatags.js" {
  type Picture = {
    format: string;
    data: number[];
  };

  type Tags = {
    title?: string;
    artist?: string;
    album?: string;
    picture?: Picture;
  };

  export function read(
    file: Blob,
    callbacks: {
      onSuccess: (result: { tags: Tags }) => void;
      onError: (error: unknown) => void;
    },
  ): void;
}
