const icpRecord = import.meta.env.VITE_ICP_RECORD?.trim();

export function IcpFooter() {
  if (!icpRecord) return null;

  return (
    <footer className="icp-footer">
      <a
        href="https://beian.miit.gov.cn/"
        target="_blank"
        rel="noopener noreferrer"
      >
        {icpRecord}
      </a>
    </footer>
  );
}
