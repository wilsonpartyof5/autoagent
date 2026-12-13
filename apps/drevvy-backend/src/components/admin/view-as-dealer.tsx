'use client';

import { useRouter } from 'next/navigation';

export function ViewAsDealerSelect({
  rooftops,
}: {
  rooftops: Array<{ id: string; name: string; qa: boolean }>;
}) {
  const router = useRouter();
  return (
    <label className="g card" style={{ display: 'grid', gap: 8 }}>
      <span className="lab">View as Dealer</span>
      <select
        className="inp"
        aria-label="View as Dealer"
        defaultValue=""
        onChange={(event) => {
          const rooftopId = event.target.value;
          if (rooftopId) router.push(`/admin/inspect/${rooftopId}`);
        }}
      >
        <option value="">Select a dealership</option>
        {rooftops.map((rooftop) => (
          <option key={rooftop.id} value={rooftop.id}>
            {rooftop.qa ? `${rooftop.name} (QA)` : rooftop.name}
          </option>
        ))}
      </select>
    </label>
  );
}
