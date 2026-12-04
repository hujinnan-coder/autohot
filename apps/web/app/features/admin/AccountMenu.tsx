// Who is signed in and the way out, for the back offices: the account button of the phone-width bar and
// the sign-out of the sidebar's footer. The engine's admin (routes/admin/layout.tsx) and the modules' admin
// (routes/admin/module-layout.tsx) both show them, so a phone reaches the way out from either.
import { IconUser } from "../../components/icons";
import { Menu, menuItemClass } from "../../components/ui/Menu";

/** Signing out: a plain form to the route that ends the session; `menu` makes its button an entry of an open Menu. */
export function SignOutForm({ className, buttonClassName, menu = false }: { className?: string; buttonClassName?: string; menu?: boolean }) {
  return (
    <form method="post" action="/api/auth/logout" className={className}>
      <button type="submit" role={menu ? "menuitem" : undefined} className={buttonClassName}>退出登录</button>
    </form>
  );
}

/** The bar's account button: opens on click, Enter, Space and the arrow keys; shows the signed-in name, then the way out. */
export function AccountMenu({ name }: { name: string }) {
  return (
    <Menu label="账号" trigger={<IconUser size={18} />}>
      {() => (
        <>
          <div className="max-w-[240px] truncate px-3 py-2 text-[12.5px] text-ink-3">{name}</div>
          <SignOutForm menu buttonClassName={menuItemClass} />
        </>
      )}
    </Menu>
  );
}
