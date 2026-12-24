import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { pictureUrl } from "./picture";
import { useHostedSession } from "./session";

/**
 * The signed-in account's picture, covering the fallback of the `Avatar` around
 * it. Nothing without one. `AvatarImage` would show the fallback at every change.
 */
export function AccountPicture() {
  const { image } = useHostedSession().account.profile;
  const url = useMemo(() => image && pictureUrl(image), [image]);
  return url ? <img src={url} alt="" className="absolute inset-0 size-full object-cover" /> : null;
}

/** What people call the signed-in account, or the plain word for it. */
export function AccountName() {
  const { t } = useTranslation();
  const { name } = useHostedSession().account.profile;
  if (!name) return t("layout.account");
  return (
    <>
      <span className="sr-only">{t("layout.account")}</span> <bdi>{name}</bdi>
    </>
  );
}
