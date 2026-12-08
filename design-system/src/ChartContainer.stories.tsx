import { CartesianChart } from "@/components/ui/chart";
export default { title: "Data Display/CartesianChart", component: CartesianChart };
const data = [{ m: "Jan", v: 12 }, { m: "Feb", v: 19 }, { m: "Mar", v: 7 }, { m: "Apr", v: 24 }, { m: "May", v: 18 }];
export const Default = {
  render: () => (
    <div className="h-48 w-80">
      <CartesianChart
        data={data}
        xKey="m"
        series={[{ key: "v", label: "Deals", kind: "bar", color: "hsl(var(--primary))" }]}
      />
    </div>
  ),
};
