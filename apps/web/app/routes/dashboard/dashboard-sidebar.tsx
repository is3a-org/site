import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarRail,
  useSidebar,
} from "@is3a/design-system/sidebar";
import { Bot, Home, MapPin, Users, Sparkles, ClipboardList } from "lucide-react";
import type { JSX } from "react";
import { Link } from "react-router";

import { IS3ALogo } from "~/components/icons/is3a";
import { StripeIcon } from "~/components/icons/stripe";
import { NavMain } from "~/components/nav-main";
import { NavUser } from "~/components/nav-user";

const navItems = [
  {
    title: "Dashboard",
    url: "/dashboard",
    icon: Home,
    adminOnly: false,
  },
  {
    title: "Membership",
    url: "/dashboard/membership",
    icon: Sparkles,
    adminOnly: false,
  },
  {
    title: "Locations",
    url: "/dashboard/admin/locations",
    icon: MapPin,
    adminOnly: true,
  },
  {
    title: "People",
    url: "/dashboard/admin/members",
    icon: Users,
    adminOnly: true,
  },
  {
    title: "Stripe",
    url: "/dashboard/admin/stripe",
    icon: StripeIcon,
    adminOnly: true,
  },
  {
    title: "Forms",
    url: "/dashboard/admin/forms",
    icon: ClipboardList,
    adminOnly: true,
  },
  {
    title: "Leyway",
    url: "/dashboard/admin/leyway",
    icon: Bot,
    adminOnly: true,
  },
];

type AppSidebarProps = React.ComponentProps<typeof Sidebar> & {
  readonly user: {
    readonly name: string;
    readonly email: string;
    readonly avatar?: string;
    readonly isAdmin: boolean;
    readonly impersonatedBy: string | null;
  };
};

function SidebarLogo(): JSX.Element {
  const { state } = useSidebar();
  const isCollapsed = state === "collapsed";

  return (
    <Link to="/">
      <IS3ALogo variant={isCollapsed ? "icon" : "full"} className="h-8" />
    </Link>
  );
}

export function DashboardNavigationSidebar({ user, ...props }: AppSidebarProps): JSX.Element {
  // Filter navigation items based on user role
  const filteredNavItems = navItems.filter((item) => !item.adminOnly || user.isAdmin);

  return (
    <Sidebar collapsible="icon" {...props}>
      <SidebarHeader>
        <div className="ml-2 w-full overflow-hidden">
          <SidebarLogo />
        </div>
      </SidebarHeader>
      <SidebarContent>
        <NavMain items={filteredNavItems} />
      </SidebarContent>
      <SidebarFooter className="gap-4">
        <NavUser user={user} />
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  );
}
