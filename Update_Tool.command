#!/bin/bash
export PATH="$HOME/.local/bin:$PATH"
cd "$(dirname "$0")"

echo "========================================================"
echo "  🔄 ĐANG KIỂM TRA VÀ CẬP NHẬT PHIÊN BẢN MỚI TỪ GITHUB"
echo "========================================================"
echo ""

if [ -d ".git" ] && command -v git &> /dev/null; then
    echo "[1/2] Đang tải mã nguồn mới nhất qua Git..."
    git pull || git pull origin main
else
    echo "[1/2] Đang tải mã nguồn mới nhất trực tiếp từ GitHub..."
    curl -sL https://github.com/khaihoansk86-debug/gphotos-eagle-ai/archive/refs/heads/main.tar.gz | tar -xz --strip-components=1 -C .
fi

echo ""
echo "[2/2] Đang kiểm tra thư viện Python..."
python3 -m pip install -r requirements-vision.txt --break-system-packages --quiet 2>/dev/null || python3 -m pip install -r requirements-vision.txt --quiet

echo ""
echo "========================================================"
echo "  ✅ CẬP NHẬT HOÀN TẤT! HỆ THỐNG ĐÃ Ở PHIÊN BẢN MỚI NHẤT"
echo "========================================================"
echo "Bạn có thể khởi động lại tool bằng run_mac.command"
read -p "Nhấn Enter để hoàn tất..."
