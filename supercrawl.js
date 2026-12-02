/**
 * SUPERCRAWL.JS - Trình thu thập SĐT hộ kinh doanh qua Google Maps (Phiên bản tối ưu)
 * ------------------------------------------------------------------------------------
 * Cải tiến và tối ưu:
 *  1. Quản lý vòng đời Chrome theo chu kỳ (mỗi 180 truy vấn đóng/mở lại browser) để giải phóng 100% RAM rác
 *  2. Giới hạn V8 heap 512MB/tab và đổi tab mỗi 25 truy vấn chống rò rỉ bộ nhớ
 *  3. Concurrency 6 tab song song cân bằng tốc độ và chống block IP
 *  3. Chặn hình ảnh, CSS, font, media để giảm băng thông và tăng tốc độ render
 *  4. Intercept XHR/Fetch responses từ Maps để bắt thêm số điện thoại
 *  5. Phạm vi địa bàn: Từ ĐÀ NẴNG trở vô NAM TRUNG BỘ, TÂY NGUYÊN, MIỀN NAM & MIỀN TÂY (loại bỏ hoàn toàn Miền Bắc & Bắc Trung Bộ)
 *  6. 30 từ khóa ngành hàng
 *  7. Dedup đầy đủ với toàn bộ dữ liệu sẵn có (88.000+ số)
 *  8. Xuất ra supercrawl.txt (tổng hợp), từ mốc dòng 32.563 bắt đầu phân tách đồng thời vào supercrawl_hcm.txt và supercrawl_tinh.txt
 */

const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');

// ===== CẤU HÌNH TỐI ƯU & CHỐNG CHẶN =====
const OUTPUT_FILE = 'supercrawl.txt';
// Lưu ý: Từ mốc dòng 32.563 của supercrawl.txt trở đi bắt đầu áp dụng cơ chế phân tách vào supercrawl_hcm.txt và supercrawl_tinh.txt
const OUTPUT_FILE_HCM = 'supercrawl_hcm.txt';
const OUTPUT_FILE_TINH = 'supercrawl_tinh.txt';
const STATE_FILE = 'supercrawl_state.json';
const CONCURRENCY = 8;           // 8 tab song song: vừa khít 8 nhân M1, chạy mát và ổn định xuyên đêm
const CYCLE_QUERIES = 250;       // Đóng/khởi động lại toàn bộ Browser sau mỗi 250 truy vấn để giải phóng 100% RAM rác
const PAGE_TIMEOUT_MS = 15000;   // 15s timeout mỗi truy vấn (đủ cho cuộn sâu 8 lần + click thẻ ẩn SĐT)
const TAB_RECYCLE_AFTER = 25;    // Tái tạo tab sau mỗi 25 truy vấn để dọn DOM cache
const DELAY_MIN = 500;           // Delay tự nhiên 500ms
const DELAY_MAX = 900;           // Delay tối đa 900ms

// Danh sách User-Agents xoay vòng (Chrome / Edge thực tế)
const USER_AGENTS = [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 Edg/124.0.0.0',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36 Edg/123.0.0.0',
    'Mozilla/5.0 (Windows NT 11.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
];

// ===== REGEX =====
const PHONE_REGEX_RAW = /(?:\+84|0)[\d\s.\-()]{8,15}\d/g;
const MOBILE_PREFIX = /^0[35789]\d{8}$/;

// ===== CÁC DOMAIN/LOẠI TÀI NGUYÊN CẦN CHẶN =====
const BLOCK_TYPES = new Set(['image', 'media', 'font', 'stylesheet']);
const BLOCK_DOMAINS = [
    'google-analytics.com', 'googletagmanager.com', 'facebook.com',
    'doubleclick.net', 'googleadservices.com', 'googlesyndication.com',
    'criteo.com', 'hotjar.com',
];

// ===== TỪ KHÓA NGÀNH HÀNG =====
const KEYWORDS = [
    // Ẩm thực
    'quán ăn', 'nhà hàng', 'quán cafe', 'quán nhậu', 'tiệm trà sữa',
    'tiệm bánh ngọt', 'bún bò', 'cơm tấm',
    // Làm đẹp & sức khỏe
    'tiệm cắt tóc', 'salon tóc', 'tiệm nail', 'spa làm đẹp',
    'thẩm mỹ viện', 'phòng khám nha khoa', 'phòng khám đa khoa',
    // Dịch vụ đời sống
    'tiệm giặt ủi', 'in ấn photocopy', 'đại lý gas', 'đại lý gạo',
    'dịch vụ chuyển nhà', 'sửa xe máy',
    // Buôn bán & bán lẻ
    'tạp hóa', 'shop quần áo', 'cửa hàng mỹ phẩm', 'cửa hàng điện thoại',
    'vật liệu xây dựng', 'tiệm vàng', 'siêu thị mini',
    'đại lý bia nước ngọt', 'cửa hàng đồ gia dụng',
    // Sản xuất & thu mua
    'thu mua phế liệu', 'sửa điện lạnh',
    // Trang trí & nội thất
    'cửa hàng nhôm kính', 'tiệm decal', 'nội thất decor',
    // Ô tô & xe cộ
    'gara ô tô', 'rửa xe ô tô', 'phụ tùng ô tô', 'cửa hàng xe máy',
    'tiệm dán phim xe', 'nâng cấp âm thanh xe hơi',
    // Xây dựng & nội thất bổ sung
    'đại lý sơn', 'cửa hàng gạch men', 'cửa hàng cửa sắt',
    'cửa hàng đèn chiếu sáng', 'lắp đặt camera an ninh',
    // Giáo dục & trẻ em
    'trung tâm tiếng Anh', 'trường mầm non tư thục', 'nhà trẻ',
    'trung tâm dạy nghề', 'lớp học vẽ',
    // Nông nghiệp & chăn nuôi
    'đại lý phân bón', 'cửa hàng thuốc trừ sâu',
    'cửa hàng thức ăn chăn nuôi', 'cửa hàng hải sản tươi sống',
    'vựa trái cây', 'cửa hàng cây giống',
    // Thú cưng & y tế
    'phòng khám thú y', 'cửa hàng thú cưng', 'nhà thuốc tây',
    'phòng khám tư nhân',
    // Lưu trú
    'nhà nghỉ', 'khách sạn mini', 'homestay',
    // May mặc & thời trang
    'tiệm may đo', 'xưởng may gia công', 'cửa hàng vải',
    // Ẩm thực & đồ uống thịnh hành TP.HCM
    'quán ốc', 'tiệm bánh mì', 'quán nướng', 'quán lẩu', 'quán chay',
    'gà rán', 'cơm văn phòng', 'tiệm xôi', 'quán chè', 'tiệm trà chanh',
    // Thể thao & Giải trí
    'bida', 'billiards', 'phòng gym', 'yoga fitness', 'sân cầu lông',
    'sân bóng đá mini',
    // Chăm sóc sắc đẹp & sức khỏe chuyên sâu
    'gội đầu dưỡng sinh', 'tiệm xăm tattoo', 'nối mi', 'chăm sóc da',
    // Dịch vụ đời sống & sửa chữa tiện ích
    'ép kính điện thoại', 'sửa điện thoại', 'cứu hộ xe máy', 'vá vỏ xe',
    'giặt sấy tự động', 'may rèm cửa', 'làm bảng hiệu quảng cáo',
    'hút hầm cầu', 'thông cống nghẹt', 'sửa khóa',
    // Bán lẻ & Quà tặng
    'cửa hàng hoa tươi', 'shop hoa', 'tiệm mắt kính',
    'cửa hàng phụ kiện điện thoại', 'yến sào', 'cửa hàng nước hoa',
    // Ẩm thực ngách (bổ sung vét sâu)
    'phở', 'hủ tiếu', 'bún đậu mắm tôm', 'bánh cuốn', 'bún thịt nướng',
    'bánh canh', 'cơm gà', 'lẩu dê', 'cháo dinh dưỡng', 'tiệm bánh kem',
    'trà đạo', 'bánh tráng trộn',
    // Dịch vụ & bán lẻ ngách (bổ sung vét sâu)
    'thay nhớt xe máy', 'vá vỏ lốp xe', 'sửa laptop', 'sửa máy tính',
    'văn phòng phẩm', 'cửa hàng mẹ và bé', 'cửa hàng điện nước',
    'tiệm cầm đồ', 'cho thuê xe máy', 'phòng trọ', 'căn hộ dịch vụ',
    'thiết kế thi công nội thất', 'giặt thảm sofa', 'sửa máy lạnh',
    'bảo dưỡng ô tô', 'phụ kiện thú cưng',
];

// ===== ĐỊA BÀN MỤC TIÊU: TỪ ĐÀ NẴNG TRỞ VÔ MIỀN NAM & MIỀN TÂY =====
// (Đã loại bỏ hoàn toàn Miền Bắc & Bắc Trung Bộ theo yêu cầu)

const LOCATIONS_HCM = [
    // 4. MIỀN NAM - TP. HỒ CHÍ MINH (Nội thành & Ngoại thành)
    // Quận 1, 3, 4, 5, 6, 7, 8, 10, 11, 12
    'Phường Bến Nghé Quận 1', 'Phường Bến Thành Quận 1', 'Phường Đa Kao Quận 1', 'Phường Tân Định Quận 1', 'Phường Cầu Ông Lãnh Quận 1', 'Phường Cô Giang Quận 1', 'Phường Cầu Kho Quận 1',
    'Phường Võ Thị Sáu Quận 3', 'Phường 1 Quận 3', 'Phường 3 Quận 3', 'Phường 5 Quận 3', 'Phường 14 Quận 3', 'Cách Mạng Tháng 8 Quận 3', 'Lê Văn Sỹ Quận 3',
    'Phường 1 Quận 4', 'Phường 4 Quận 4', 'Phường 9 Quận 4', 'Phường 13 Quận 4', 'Phường 16 Quận 4', 'Hoàng Diệu Quận 4', 'Đoàn Văn Bơ Quận 4',
    'Phường 1 Quận 5', 'Phường 5 Quận 5', 'Phường 9 Quận 5', 'Phường 11 Quận 5', 'Phường 14 Quận 5', 'Chợ Lớn Quận 5', 'Trần Hưng Đạo Quận 5',
    'Phường 1 Quận 6', 'Phường 6 Quận 6', 'Phường 10 Quận 6', 'Phường 11 Quận 6', 'Phường 12 Quận 6', 'Phường 13 Quận 6', 'Phường 14 Quận 6', 'Hậu Giang Quận 6', 'Bà Hom Quận 6',
    'Tân Thuận Đông Quận 7', 'Tân Thuận Tây Quận 7', 'Tân Kiểng Quận 7', 'Tân Hưng Quận 7', 'Bình Thuận Quận 7', 'Tân Quy Quận 7', 'Phú Thuận Quận 7', 'Tân Phong Quận 7', 'Phú Mỹ Quận 7', 'Huỳnh Tấn Phát Quận 7', 'Nguyễn Thị Thập Quận 7',
    'Phường 1 Quận 8', 'Phường 2 Quận 8', 'Phường 4 Quận 8', 'Phường 5 Quận 8', 'Phường 6 Quận 8', 'Phường 7 Quận 8', 'Phường 10 Quận 8', 'Phường 14 Quận 8', 'Phường 15 Quận 8', 'Phường 16 Quận 8', 'Phạm Thế Hiển Quận 8',
    'Phường 1 Quận 10', 'Phường 6 Quận 10', 'Phường 10 Quận 10', 'Phường 12 Quận 10', 'Phường 14 Quận 10', 'Phường 15 Quận 10', 'Tô Hiến Thành Quận 10', 'Lý Thường Kiệt Quận 10', 'Thành Thái Quận 10',
    'Phường 1 Quận 11', 'Phường 5 Quận 11', 'Phường 8 Quận 11', 'Phường 11 Quận 11', 'Phường 14 Quận 11', 'Phường 15 Quận 11', 'Lạc Long Quân Quận 11', 'Lê Đại Hành Quận 11',
    'Thạnh Xuân Quận 12', 'Thạnh Lộc Quận 12', 'An Phú Đông Quận 12', 'Thới An Quận 12', 'Hiệp Thành Quận 12', 'Tân Chánh Hiệp Quận 12', 'Tân Thới Hiệp Quận 12', 'Đông Hưng Thuận Quận 12', 'Tân Thới Nhất Quận 12', 'Tân Hưng Thuận Quận 12', 'Trung Mỹ Tây Quận 12', 'Hà Huy Giáp Quận 12', 'Nguyễn Ảnh Thủ Quận 12', 'Lê Văn Khương Quận 12', 'Tô Ký Quận 12',
    // TP. Thủ Đức
    'Linh Xuân Thủ Đức', 'Hiệp Bình Phước Thủ Đức', 'Hiệp Bình Chánh Thủ Đức', 'Tam Bình Thủ Đức', 'Tam Phú Thủ Đức', 'Bình Chiểu Thủ Đức', 'Linh Trung Thủ Đức', 'Linh Tây Thủ Đức', 'Linh Đông Thủ Đức', 'Linh Chiểu Thủ Đức', 'Bình Thọ Thủ Đức', 'Trường Thọ Thủ Đức', 'Võ Văn Ngân Thủ Đức', 'Kha Vạn Cân Thủ Đức', 'Đặng Văn Bi Thủ Đức', 'Long Trường Thủ Đức', 'Trường Thạnh Thủ Đức', 'Long Phước Thủ Đức', 'Long Bình Thủ Đức', 'Long Thạnh Mỹ Thủ Đức', 'Phú Hữu Thủ Đức', 'Tăng Nhơn Phú A Thủ Đức', 'Tăng Nhơn Phú B Thủ Đức', 'Phước Long A Thủ Đức', 'Phước Long B Thủ Đức', 'Hiệp Phú Thủ Đức', 'Tân Phú Thủ Đức', 'Lê Văn Việt Thủ Đức', 'Đỗ Xuân Hợp Thủ Đức', 'Nguyễn Duy Trinh Thủ Đức', 'An Phú Thủ Đức', 'An Khánh Thủ Đức', 'Thảo Điền Thủ Đức', 'Bình Trưng Đông Thủ Đức', 'Bình Trưng Tây Thủ Đức', 'Cát Lái Thủ Đức', 'Thạnh Mỹ Lợi Thủ Đức', 'Nguyễn Thị Định Thủ Đức',
    // Bình Thạnh, Phú Nhuận, Gò Vấp, Tân Bình, Tân Phú, Bình Tân
    'Phường 1 Bình Thạnh', 'Phường 2 Bình Thạnh', 'Phường 3 Bình Thạnh', 'Phường 6 Bình Thạnh', 'Phường 7 Bình Thạnh', 'Phường 11 Bình Thạnh', 'Phường 12 Bình Thạnh', 'Phường 13 Bình Thạnh', 'Phường 14 Bình Thạnh', 'Phường 17 Bình Thạnh', 'Phường 19 Bình Thạnh', 'Phường 24 Bình Thạnh', 'Phường 25 Bình Thạnh', 'Phường 26 Bình Thạnh', 'Phường 27 Bình Thạnh', 'Phường 28 Bình Thạnh', 'Nơ Trang Long Bình Thạnh', 'Bạch Đằng Bình Thạnh', 'Xô Viết Nghệ Tĩnh Bình Thạnh', 'Đinh Bộ Lĩnh Bình Thạnh',
    'Phường 1 Phú Nhuận', 'Phường 2 Phú Nhuận', 'Phường 4 Phú Nhuận', 'Phường 6 Phú Nhuận', 'Phường 7 Phú Nhuận', 'Phường 8 Phú Nhuận', 'Phường 9 Phú Nhuận', 'Phường 10 Phú Nhuận', 'Phường 15 Phú Nhuận', 'Phường 17 Phú Nhuận', 'Phan Xích Long Phú Nhuận', 'Hoàng Văn Thụ Phú Nhuận',
    'Phường 1 Gò Vấp', 'Phường 3 Gò Vấp', 'Phường 4 Gò Vấp', 'Phường 5 Gò Vấp', 'Phường 6 Gò Vấp', 'Phường 7 Gò Vấp', 'Phường 8 Gò Vấp', 'Phường 9 Gò Vấp', 'Phường 10 Gò Vấp', 'Phường 11 Gò Vấp', 'Phường 12 Gò Vấp', 'Phường 13 Gò Vấp', 'Phường 14 Gò Vấp', 'Phường 15 Gò Vấp', 'Phường 16 Gò Vấp', 'Phường 17 Gò Vấp', 'Quang Trung Gò Vấp', 'Phan Văn Trị Gò Vấp', 'Lê Đức Thọ Gò Vấp', 'Nguyễn Oanh Gò Vấp', 'Thống Nhất Gò Vấp', 'Cây Trâm Gò Vấp',
    'Phường 1 Tân Bình', 'Phường 2 Tân Bình', 'Phường 3 Tân Bình', 'Phường 4 Tân Bình', 'Phường 5 Tân Bình', 'Phường 6 Tân Bình', 'Phường 7 Tân Bình', 'Phường 8 Tân Bình', 'Phường 9 Tân Bình', 'Phường 10 Tân Bình', 'Phường 11 Tân Bình', 'Phường 12 Tân Bình', 'Phường 13 Tân Bình', 'Phường 15 Tân Bình', 'Cộng Hòa Tân Bình', 'Trường Chinh Tân Bình', 'Hoàng Hoa Thám Tân Bình',
    'Phường 1 Tân Phú', 'Phường 2 Tân Phú', 'Phường 4 Tân Phú', 'Phường 6 Tân Phú', 'Phường 7 Tân Phú', 'Phường 8 Tân Phú', 'Tân Sơn Nhì Tân Phú', 'Tây Thạnh Tân Phú', 'Sơn Kỳ Tân Phú', 'Tân Quý Tân Phú', 'Tân Thành Tân Phú', 'Phú Thọ Hòa Tân Phú', 'Phú Thạnh Tân Phú', 'Phú Trung Tân Phú', 'Hòa Thạnh Tân Phú', 'Hiệp Tân Tân Phú', 'Tân Thới Hòa Tân Phú', 'Lũy Bán Bích Tân Phú', 'Thoại Ngọc Hầu Tân Phú',
    'Bình Hưng Hòa Bình Tân', 'Bình Hưng Hòa A Bình Tân', 'Bình Hưng Hòa B Bình Tân', 'Bình Trị Đông Bình Tân', 'Bình Trị Đông A Bình Tân', 'Bình Trị Đông B Bình Tân', 'Tân Tạo Bình Tân', 'Tân Tạo A Bình Tân', 'An Lạc Bình Tân', 'An Lạc A Bình Tân', 'Khu Tên Lửa Bình Tân', 'Mã Lò Bình Tân', 'Hương Lộ 2 Bình Tân', 'Kinh Dương Vương Bình Tân',
    // Ngoại thành TP.HCM: Hóc Môn, Bình Chánh, Củ Chi, Nhà Bè, Cần Giờ
    'Thị trấn Hóc Môn', 'Bà Điểm Hóc Môn', 'Xuân Thới Thượng Hóc Môn', 'Xuân Thới Đông Hóc Môn', 'Xuân Thới Sơn Hóc Môn', 'Đông Thạnh Hóc Môn', 'Nhị Bình Hóc Môn', 'Tân Thới Nhì Hóc Môn', 'Tân Hiệp Hóc Môn', 'Thới Tam Thôn Hóc Môn', 'Trung Chánh Hóc Môn', 'Tân Xuân Hóc Môn', 'Phan Văn Hớn Hóc Môn', 'Nguyễn Văn Bứa Hóc Môn', 'Đặng Thúc Vịnh Hóc Môn', 'Lê Thị Hà Hóc Môn',
    'Thị trấn Tân Túc Bình Chánh', 'Vĩnh Lộc A Bình Chánh', 'Vĩnh Lộc B Bình Chánh', 'Tân Kiên Bình Chánh', 'Tân Nhựt Bình Chánh', 'Bình Hưng Bình Chánh', 'Phong Phú Bình Chánh', 'Đa Phước Bình Chánh', 'An Phú Tây Bình Chánh', 'Hưng Long Bình Chánh', 'Quy Đức Bình Chánh', 'Tân Quý Tây Bình Chánh', 'Bình Chánh Bình Chánh', 'Lê Minh Xuân Bình Chánh', 'Phạm Văn Hai Bình Chánh', 'Quốc lộ 50 Bình Chánh', 'Quốc lộ 1A Bình Chánh', 'Đinh Đức Thiện Bình Chánh', 'Trần Văn Giàu Bình Chánh', 'Nguyễn Văn Linh Bình Chánh',
    'Thị trấn Củ Chi', 'Tân Phú Trung Củ Chi', 'Tân Thạnh Đông Củ Chi', 'Tân Thạnh Tây Củ Chi', 'Trung An Củ Chi', 'Phú Hòa Đông Củ Chi', 'Bình Mỹ Củ Chi', 'An Nhơn Tây Củ Chi', 'Nhuận Đức Củ Chi', 'Phạm Văn Cội Củ Chi', 'Thái Mỹ Củ Chi', 'Phước Vĩnh An Củ Chi', 'Phước Hiệp Củ Chi', 'Phước Thạnh Củ Chi', 'Tân Thông Hội Củ Chi', 'Trung Lập Hạ Củ Chi', 'Trung Lập Thượng Củ Chi', 'Phú Mỹ Hưng Củ Chi', 'An Phú Củ Chi', 'Tân An Hội Củ Chi', 'Tỉnh lộ 8 Củ Chi', 'Tỉnh lộ 15 Củ Chi', 'Tỉnh lộ 2 Củ Chi', 'Quốc lộ 22 Củ Chi',
    'Thị trấn Nhà Bè', 'Phước Kiển Nhà Bè', 'Phước Lộc Nhà Bè', 'Nhơn Đức Nhà Bè', 'Phú Xuân Nhà Bè', 'Long Thới Nhà Bè', 'Hiệp Phước Nhà Bè', 'Huỳnh Tấn Phát Nhà Bè', 'Nguyễn Hữu Thọ Nhà Bè', 'Lê Văn Lương Nhà Bè',
    'Thị trấn Cần Thạnh Cần Giờ', 'Long Hòa Cần Giờ', 'Bình Khánh Cần Giờ', 'An Thới Đông Cần Giờ', 'Tam Thôn Hiệp Cần Giờ', 'Lý Nhơn Cần Giờ', 'Thạnh An Cần Giờ', 'Duyên Hải Cần Giờ', 'Rừng Sác Cần Giờ',
    // Khu Công Nghiệp & Khu Chế Xuất TP.HCM
    'KCN Tân Bình', 'KCN Vĩnh Lộc', 'KCN Tân Tạo', 'KCN Hiệp Phước', 'KCX Tân Thuận', 'KCX Linh Trung 1', 'KCX Linh Trung 2', 'Khu Công Nghệ Cao Quận 9', 'KCN Tây Bắc Củ Chi', 'KCN Đông Nam Củ Chi', 'KCN Lê Minh Xuân', 'KCN Phong Phú', 'KCN Cát Lái',
    // Chợ lớn & Chợ đầu mối TP.HCM
    'Chợ Bến Thành Quận 1', 'Chợ Tân Định Quận 1', 'Chợ Bình Tây Quận 6', 'Chợ An Đông Quận 5', 'Chợ Bà Chiểu Bình Thạnh', 'Chợ Thị Nghè Bình Thạnh', 'Chợ Hạnh Thông Tây Gò Vấp', 'Chợ Thủ Đức', 'Chợ Đầu Mối Thủ Đức', 'Chợ Đầu Mối Bình Điền', 'Chợ Đầu Mối Hóc Môn', 'Chợ Tân Bình', 'Chợ Phạm Văn Hai Tân Bình', 'Chợ Hoàng Hoa Thám Tân Bình', 'Chợ Phú Lâm Quận 6', 'Chợ Xóm Chiếu Quận 4', 'Chợ Vườn Chuối Quận 3', 'Chợ Gò Vấp',
    // Khu dân cư & Đại đô thị (loại trừ các tòa không có hạ tầng FPT)
    'Vinhomes Central Park Bình Thạnh', 'Vinhomes Grand Park Thủ Đức', 'Phú Mỹ Hưng Quận 7', 'Khu đô thị Sala Thủ Đức', 'Khu dân cư Trung Sơn Bình Chánh', 'Khu dân cư Him Lam Quận 7', 'Khu dân cư CityLand Gò Vấp', 'Sunrise City Quận 7', 'Khu dân cư Conic Bình Chánh', 'Khu dân cư Gia Hòa Thủ Đức',
    // Trục đường thương mại sầm uất TP.HCM
    'Nguyễn Trãi Quận 5', 'Nguyễn Trãi Quận 1', 'Sư Vạn Hạnh Quận 10', 'Ba Tháng Hai Quận 10', 'Nguyễn Tri Phương Quận 10', 'Nguyễn Đình Chiểu Quận 3', 'Hai Bà Trưng Quận 1', 'Lý Tự Trọng Quận 1', 'Lê Lợi Quận 1', 'Võ Văn Tần Quận 3', 'Điện Biên Phủ Bình Thạnh', 'Nguyễn Gia Trí Bình Thạnh', 'Phan Đăng Lưu Phú Nhuận', 'Trường Sa Phú Nhuận', 'Hoàng Sa Quận 1', 'Lê Quang Định Bình Thạnh', 'Nguyễn Văn Nghi Gò Vấp', 'Dương Quảng Hàm Gò Vấp', 'Phạm Văn Đồng Thủ Đức', 'Tô Ngọc Vân Thủ Đức', 'Nguyễn Xiển Thủ Đức', 'Tân Kỳ Tân Quý Tân Phú', 'Hòa Bình Tân Phú', 'Tỉnh Lộ 10 Bình Tân', 'Lê Văn Quới Bình Tân', 'Nguyễn Thị Tú Bình Tân', 'Phan Huy Ích Gò Vấp', 'Lê Trọng Tấn Tân Phú', 'Bùi Viện Quận 1', 'Pasteur Quận 1'
];

const LOCATIONS_PROVINCES = [
    // =====================================================================
    // 1. ĐÀ NẴNG (Thành phố trực thuộc TW)
    // =====================================================================
    'Hải Châu Đà Nẵng', 'Thanh Khê Đà Nẵng', 'Sơn Trà Đà Nẵng',
    'Ngũ Hành Sơn Đà Nẵng', 'Liên Chiểu Đà Nẵng', 'Cẩm Lệ Đà Nẵng',
    'Hòa Vang Đà Nẵng',

    // =====================================================================
    // 2. DUYÊN HẢI NAM TRUNG BỘ
    // =====================================================================
    // Quảng Nam
    'Thành phố Hội An Quảng Nam', 'Thành phố Tam Kỳ Quảng Nam',
    'Điện Bàn Quảng Nam', 'Đại Lộc Quảng Nam', 'Duy Xuyên Quảng Nam',
    'Núi Thành Quảng Nam', 'Thăng Bình Quảng Nam', 'Phú Ninh Quảng Nam',
    'Quế Sơn Quảng Nam',
    // Quảng Ngãi
    'Thành phố Quảng Ngãi Quảng Ngãi', 'Thị xã Đức Phổ Quảng Ngãi',
    'Tư Nghĩa Quảng Ngãi', 'Sơn Tịnh Quảng Ngãi', 'Bình Sơn Quảng Ngãi',
    'Mộ Đức Quảng Ngãi', 'Nghĩa Hành Quảng Ngãi',
    // Bình Định
    'Thành phố Quy Nhơn Bình Định', 'Thị xã An Nhơn Bình Định',
    'Thị xã Hoài Nhơn Bình Định', 'Tuy Phước Bình Định', 'Phù Mỹ Bình Định',
    'Phù Cát Bình Định', 'Tây Sơn Bình Định',
    // Phú Yên
    'Thành phố Tuy Hòa Phú Yên', 'Thị xã Sông Cầu Phú Yên',
    'Thị xã Đông Hòa Phú Yên', 'Tuy An Phú Yên', 'Tây Hòa Phú Yên',
    'Phú Hòa Phú Yên',
    // Khánh Hòa
    'Thành phố Nha Trang Khánh Hòa', 'Thành phố Cam Ranh Khánh Hòa',
    'Thị xã Ninh Hòa Khánh Hòa', 'Diên Khánh Khánh Hòa',
    'Cam Lâm Khánh Hòa', 'Vạn Ninh Khánh Hòa',
    // Ninh Thuận
    'Thành phố Phan Rang Ninh Thuận', 'Ninh Hải Ninh Thuận',
    'Ninh Phước Ninh Thuận', 'Ninh Sơn Ninh Thuận',
    'Thuận Bắc Ninh Thuận', 'Thuận Nam Ninh Thuận',
    // Bình Thuận
    'Thành phố Phan Thiết Bình Thuận', 'Thị xã La Gi Bình Thuận',
    'Hàm Thuận Nam Bình Thuận', 'Hàm Thuận Bắc Bình Thuận',
    'Bắc Bình Bình Thuận', 'Tuy Phong Bình Thuận',
    'Đức Linh Bình Thuận', 'Tánh Linh Bình Thuận', 'Hàm Tân Bình Thuận',

    // =====================================================================
    // 3. TÂY NGUYÊN
    // =====================================================================
    // Kon Tum
    'Thành phố Kon Tum Kon Tum', 'Ngọc Hồi Kon Tum', 'Đắk Hà Kon Tum', 'Đắk Tô Kon Tum',
    // Gia Lai
    'Thành phố Pleiku Gia Lai', 'Thị xã An Khê Gia Lai',
    'Thị xã Ayun Pa Gia Lai', 'Chư Sê Gia Lai', 'Chư Prông Gia Lai',
    'Đức Cơ Gia Lai', 'Ia Grai Gia Lai', 'Đak Đoa Gia Lai',
    // Đắk Lắk
    'Thành phố Buôn Ma Thuột Đắk Lắk', 'Thị xã Buôn Hồ Đắk Lắk',
    'Cư M\'gar Đắk Lắk', 'Krông Búk Đắk Lắk', 'Ea H\'leo Đắk Lắk',
    'Krông Pắc Đắk Lắk', 'Cư Kuin Đắk Lắk', 'Krông Năng Đắk Lắk',
    // Đắk Nông
    'Thành phố Gia Nghĩa Đắk Nông', 'Đắk Mil Đắk Nông',
    'Đắk R\'lấp Đắk Nông', 'Đắk Song Đắk Nông', 'Cư Jút Đắk Nông',
    // Lâm Đồng
    'Thành phố Đà Lạt Lâm Đồng', 'Thành phố Bảo Lộc Lâm Đồng',
    'Đức Trọng Lâm Đồng', 'Di Linh Lâm Đồng', 'Bảo Lâm Lâm Đồng',
    'Đơn Dương Lâm Đồng', 'Lâm Hà Lâm Đồng', 'Đam Rông Lâm Đồng',

    // =====================================================================
    // 5. MIỀN NAM - CÁC TỈNH ĐÔNG NAM BỘ
    // =====================================================================
    // Bình Dương
    'Thành phố Thủ Dầu Một Bình Dương', 'Thành phố Thuận An Bình Dương', 'Thành phố Dĩ An Bình Dương',
    'Thành phố Tân Uyên Bình Dương', 'Thị xã Bến Cát Bình Dương', 'Huyện Bàu Bàng Bình Dương',
    'Huyện Bắc Tân Uyên Bình Dương', 'Huyện Dầu Tiếng Bình Dương', 'Huyện Phú Giáo Bình Dương',
    // Đồng Nai
    'Thành phố Biên Hòa Đồng Nai', 'Thành phố Long Khánh Đồng Nai', 'Huyện Long Thành Đồng Nai',
    'Huyện Nhơn Trạch Đồng Nai', 'Huyện Trảng Bom Đồng Nai', 'Huyện Thống Nhất Đồng Nai',
    'Huyện Vĩnh Cửu Đồng Nai', 'Huyện Cẩm Mỹ Đồng Nai', 'Huyện Xuân Lộc Đồng Nai',
    'Huyện Định Quán Đồng Nai', 'Huyện Tân Phú Đồng Nai',
    // Bà Rịa - Vũng Tàu
    'Thành phố Vũng Tàu Bà Rịa Vũng Tàu', 'Thành phố Bà Rịa Bà Rịa Vũng Tàu', 'Thị xã Phú Mỹ Bà Rịa Vũng Tàu',
    'Huyện Châu Đức Bà Rịa Vũng Tàu', 'Huyện Long Điền Bà Rịa Vũng Tàu', 'Huyện Đất Đỏ Bà Rịa Vũng Tàu',
    'Huyện Xuyên Mộc Bà Rịa Vũng Tàu',
    // Tây Ninh
    'Thành phố Tây Ninh Tây Ninh', 'Thị xã Trảng Bàng Tây Ninh', 'Thị xã Hòa Thành Tây Ninh',
    'Huyện Bến Cầu Tây Ninh', 'Huyện Châu Thành Tây Ninh', 'Huyện Dương Minh Châu Tây Ninh',
    'Huyện Gò Dầu Tây Ninh', 'Huyện Tân Biên Tây Ninh', 'Huyện Tân Châu Tây Ninh',
    // Bình Phước
    'Thành phố Đồng Xoài Bình Phước', 'Thị xã Chơn Thành Bình Phước', 'Thị xã Bình Long Bình Phước',
    'Thị xã Phước Long Bình Phước', 'Huyện Đồng Phú Bình Phước', 'Huyện Hớn Quản Bình Phước',
    'Huyện Lộc Ninh Bình Phước', 'Huyện Bù Đăng Bình Phước', 'Huyện Bù Đốp Bình Phước',

    // =====================================================================
    // 6. MIỀN TÂY (13 TỈNH THÀNH ĐỒNG BẰNG SÔNG CỬU LONG)
    // =====================================================================
    // Cần Thơ
    'Ninh Kiều Cần Thơ', 'Cái Khế Ninh Kiều Cần Thơ', 'Xuân Khánh Ninh Kiều Cần Thơ', 'An Khánh Ninh Kiều Cần Thơ',
    'Cái Răng Cần Thơ', 'Lê Bình Cái Răng Cần Thơ', 'Hưng Phú Cái Răng Cần Thơ',
    'Bình Thủy Cần Thơ', 'Trà Nóc Bình Thủy Cần Thơ', 'Long Hòa Bình Thủy Cần Thơ',
    'Ô Môn Cần Thơ', 'Thốt Nốt Cần Thơ', 'Phong Điền Cần Thơ', 'Thới Lai Cần Thơ', 'Cờ Đỏ Cần Thơ',
    // Long An
    'Thành phố Tân An Long An', 'Bến Lức Long An', 'Đức Hòa Long An', 'Cần Giuộc Long An', 'Cần Đước Long An',
    'Hậu Nghĩa Long An', 'Thủ Thừa Long An', 'Tân Thạnh Long An', 'Thạnh Hóa Long An', 'Châu Thành Long An',
    'Tân Trụ Long An', 'Kiến Tường Long An', 'Mộc Hóa Long An', 'Vĩnh Hưng Long An', 'Tân Hưng Long An', 'Đức Huệ Long An',
    // Tiền Giang
    'Thành phố Mỹ Tho Tiền Giang', 'Thị xã Gò Công Tiền Giang', 'Thị xã Cai Lậy Tiền Giang', 'Châu Thành Tiền Giang',
    'Cái Bè Tiền Giang', 'Chợ Gạo Tiền Giang', 'Tân Phước Tiền Giang', 'Gò Công Đông Tiền Giang',
    'Gò Công Tây Tiền Giang', 'Tân Phú Đông Tiền Giang',
    // Bến Tre
    'Thành phố Bến Tre Bến Tre', 'Mỏ Cày Nam Bến Tre', 'Mỏ Cày Bắc Bến Tre', 'Ba Tri Bến Tre',
    'Châu Thành Bến Tre', 'Bình Đại Bến Tre', 'Giồng Trôm Bến Tre', 'Thạnh Phú Bến Tre', 'Chợ Lách Bến Tre',
    // Vĩnh Long
    'Thành phố Vĩnh Long Vĩnh Long', 'Thị xã Bình Minh Vĩnh Long', 'Long Hồ Vĩnh Long', 'Mang Thít Vĩnh Long',
    'Tam Bình Vĩnh Long', 'Trà Ôn Vĩnh Long', 'Vũng Liêm Vĩnh Long', 'Bình Tân Vĩnh Long',
    // Đồng Tháp
    'Thành phố Cao Lãnh Đồng Tháp', 'Thành phố Sa Đéc Đồng Tháp', 'Thành phố Hồng Ngự Đồng Tháp',
    'Huyện Lấp Vò Đồng Tháp', 'Huyện Lai Vung Đồng Tháp', 'Huyện Châu Thành Đồng Tháp',
    'Huyện Tam Nông Đồng Tháp', 'Huyện Tân Hồng Đồng Tháp', 'Huyện Thanh Bình Đồng Tháp', 'Huyện Tháp Mười Đồng Tháp',
    // An Giang
    'Thành phố Long Xuyên An Giang', 'Thành phố Châu Đốc An Giang', 'Thị xã Tân Châu An Giang',
    'Chợ Mới An Giang', 'Thoại Sơn An Giang', 'Tri Tôn An Giang', 'Tịnh Biên An Giang',
    'Châu Phú An Giang', 'Châu Thành An Giang', 'Phú Tân An Giang', 'An Phú An Giang',
    // Kiên Giang
    'Thành phố Rạch Giá Kiên Giang', 'Thành phố Phú Quốc Kiên Giang', 'Thành phố Hà Tiên Kiên Giang',
    'Huyện Kiên Lương Kiên Giang', 'Huyện Hòn Đất Kiên Giang', 'Huyện Tân Hiệp Kiên Giang',
    'Huyện Châu Thành Kiên Giang', 'Huyện Giồng Riềng Kiên Giang', 'Huyện Gò Quao Kiên Giang',
    'Huyện An Biên Kiên Giang', 'Huyện Vĩnh Thuận Kiên Giang',
    // Hậu Giang
    'Thành phố Vị Thanh Hậu Giang', 'Thành phố Ngã Bảy Hậu Giang', 'Thị xã Long Mỹ Hậu Giang',
    'Huyện Phụng Hiệp Hậu Giang', 'Huyện Châu Thành Hậu Giang', 'Huyện Châu Thành A Hậu Giang', 'Huyện Vị Thủy Hậu Giang',
    // Trà Vinh
    'Thành phố Trà Vinh Trà Vinh', 'Huyện Càng Long Trà Vinh', 'Huyện Cầu Kè Trà Vinh',
    'Huyện Tiểu Cần Trà Vinh', 'Huyện Châu Thành Trà Vinh', 'Huyện Cầu Ngang Trà Vinh',
    'Huyện Trà Cú Trà Vinh', 'Thị xã Duyên Hải Trà Vinh',
    // Sóc Trăng
    'Thành phố Sóc Trăng Sóc Trăng', 'Thị xã Ngã Năm Sóc Trăng', 'Thị xã Vĩnh Châu Sóc Trăng',
    'Huyện Kế Sách Sóc Trăng', 'Huyện Mỹ Tú Sóc Trăng', 'Huyện Thạnh Trị Sóc Trăng',
    'Huyện Châu Thành Sóc Trăng', 'Huyện Mỹ Xuyên Sóc Trăng', 'Huyện Trần Đề Sóc Trăng',
    // Bạc Liêu
    'Thành phố Bạc Liêu Bạc Liêu', 'Thị xã Giá Rai Bạc Liêu', 'Huyện Hồng Dân Bạc Liêu',
    'Huyện Phước Long Bạc Liêu', 'Huyện Vĩnh Lợi Bạc Liêu', 'Huyện Đông Hải Bạc Liêu', 'Huyện Hòa Bình Bạc Liêu',
    // Cà Mau
    'Thành phố Cà Mau Cà Mau', 'Huyện Đầm Dơi Cà Mau', 'Huyện Cái Nước Cà Mau',
    'Huyện Trần Văn Thời Cà Mau', 'Huyện Thới Bình Cà Mau', 'Huyện Năm Căn Cà Mau',
    'Huyện Phú Tân Cà Mau', 'Huyện U Minh Cà Mau'
];

const LOCATIONS = [
    ...LOCATIONS_HCM.map(loc => ({ loc, isHcm: true })),
    ...LOCATIONS_PROVINCES.map(loc => ({ loc, isHcm: false }))
];

// ===== LƯỚI TỌA ĐỘ GPS MỞ RỘNG (MỤC 1, 2, 3) =====
const GEO_GRID_CORE_KEYWORDS = [
    'quán ăn', 'quán cafe', 'tạp hóa', 'tiệm cắt tóc', 'spa làm đẹp',
    'phòng khám nha khoa', 'sửa xe máy', 'nhà thuốc tây', 'phòng trọ', 'bida',
    'quán nhậu', 'cơm tấm', 'phở', 'hủ tiếu', 'tiệm nail',
    'tiệm giặt ủi', 'sửa điện lạnh', 'gara ô tô', 'vật liệu xây dựng', 'cửa hàng điện thoại',
    'shop quần áo', 'tiệm vàng', 'phòng khám thú y', 'cửa hàng hoa tươi', 'tiệm bánh mì',
    'tiệm trà sữa', 'cửa hàng nhôm kính', 'in ấn photocopy', 'cửa hàng đồ gia dụng', 'cửa hàng mỹ phẩm',
];

const generateGeoGridHcm = () => {
    const points = [];
    // Mục 1: Lưới chính TP.HCM (bước nhảy 0.012° ~1.3km, zoom 16z)
    for (let lat = 10.68; lat <= 10.90; lat += 0.012) {
        for (let lng = 106.56; lng <= 106.82; lng += 0.012) {
            points.push({ lat: lat.toFixed(4), lng: lng.toFixed(4), zoom: '16z' });
        }
    }
    return points;
};

const generateGeoGridDenseAndSuburbHcm = () => {
    const points = [];
    const seen = new Set(generateGeoGridHcm().map(p => `${p.lat},${p.lng}`));
    // Mục 2a: Siết lưới trung tâm mật độ cao 0.006° (~650m, zoom 17z)
    for (let lat = 10.740; lat <= 10.854; lat += 0.006) {
        for (let lng = 106.620; lng <= 106.734; lng += 0.006) {
            const k = `${lat.toFixed(4)},${lng.toFixed(4)}`;
            if (!seen.has(k)) {
                seen.add(k);
                points.push({ lat: lat.toFixed(4), lng: lng.toFixed(4), zoom: '17z' });
            }
        }
    }
    // Mục 2b: Vùng ven Củ Chi (10.91..11.10, 106.42..106.62)
    for (let lat = 10.91; lat <= 11.10; lat += 0.025) {
        for (let lng = 106.42; lng <= 106.62; lng += 0.025) {
            points.push({ lat: lat.toFixed(4), lng: lng.toFixed(4), zoom: '16z' });
        }
    }
    // Mục 2c: Vùng ven Bình Chánh Tây/Nam & Nhà Bè Nam (10.60..10.675)
    for (let lat = 10.60; lat <= 10.675; lat += 0.020) {
        for (let lng = 106.52; lng <= 106.76; lng += 0.020) {
            points.push({ lat: lat.toFixed(4), lng: lng.toFixed(4), zoom: '16z' });
        }
    }
    return points;
};

const generateGeoGridProvinces = () => {
    const zones = [
        // Bình Dương (Thủ Dầu Một, Thuận An, Dĩ An)
        { latMin: 10.88, latMax: 11.04, lngMin: 106.64, lngMax: 106.78, step: 0.018 },
        // Đồng Nai (Biên Hòa)
        { latMin: 10.90, latMax: 10.99, lngMin: 106.78, lngMax: 106.92, step: 0.018 },
        // Đà Nẵng (Hải Châu, Thanh Khê, Sơn Trà, Liên Chiểu, Cẩm Lệ)
        { latMin: 16.00, latMax: 16.10, lngMin: 108.14, lngMax: 108.25, step: 0.015 },
        // Cần Thơ (Ninh Kiều, Cái Răng, Bình Thủy)
        { latMin: 10.00, latMax: 10.08, lngMin: 105.72, lngMax: 105.81, step: 0.015 },
        // Vũng Tàu
        { latMin: 10.33, latMax: 10.42, lngMin: 107.06, lngMax: 107.14, step: 0.015 },
        // Nha Trang
        { latMin: 12.20, latMax: 12.29, lngMin: 109.15, lngMax: 109.22, step: 0.015 },
    ];
    const points = [];
    for (const z of zones) {
        for (let lat = z.latMin; lat <= z.latMax; lat += z.step) {
            for (let lng = z.lngMin; lng <= z.lngMax; lng += z.step) {
                points.push({ lat: lat.toFixed(4), lng: lng.toFixed(4), zoom: '16z' });
            }
        }
    }
    return points;
};

const GEO_GRID_POINTS_HCM = generateGeoGridHcm();
const GEO_GRID_EXTRA_HCM = generateGeoGridDenseAndSuburbHcm();
const GEO_GRID_POINTS_PROVINCES = generateGeoGridProvinces();

// ===== NGUỒN ĐẺ SỐ MỚI MỖI NGÀY (HTTP FETCH SIÊU NHẸ, KHÔNG CẦN CHROME) =====
const DAILY_BLACKLIST_PHONES = new Set([
    '0909316890', // Tổng đài phongtro123
    '0902657123',
]);

const DAILY_FEED_SOURCES = [
    { name: 'PhongTro123-PhongTro-HCM', baseUrl: 'https://phongtro123.com/tinh-thanh/ho-chi-minh', pages: 15 },
    { name: 'PhongTro123-CanHo-HCM', baseUrl: 'https://phongtro123.com/cho-thue-can-ho-ho-chi-minh', pages: 15 },
    { name: 'PhongTro123-MatBang-HCM', baseUrl: 'https://phongtro123.com/cho-thue-mat-bang-ho-chi-minh', pages: 15 },
    { name: 'BDS123-NhaDat-HCM', baseUrl: 'https://bds123.vn/nha-dat-ban-ho-chi-minh.html', pages: 10 },
];

// ===== TIỆN ÍCH =====
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// Tránh crash toàn bộ process do unhandled rejection hoặc uncaught exception
process.on('unhandledRejection', (reason) => {
    console.error('[UnhandledRejection]', reason && reason.message ? reason.message : reason);
});
process.on('uncaughtException', (err) => {
    console.error('[UncaughtException]', err && err.message ? err.message : err);
});

// ===== DEDUP: NẠP TẤT CẢ SĐT HIỆN CÓ =====
const loadExistingPhones = () => {
    const phones = new Set();
    const targetFiles = [
        'ngoaithanh.txt', 'DATA_KHACH_HANG_TONG_HOP.txt',
        'Lich_Su_Da_Xuat.txt',
    ];

    let scanned = 0;
    const allFiles = fs.readdirSync(__dirname);
    for (const file of allFiles) {
        const lower = file.toLowerCase();
        if (!lower.endsWith('.txt')) continue;
        if (
            targetFiles.includes(file) ||
            file.startsWith('data_khach_hang') ||
            file.startsWith('supercrawl') ||
            file === 'sdt_binh_tan.txt'
        ) {
            scanned++;
            try {
                const data = fs.readFileSync(path.join(__dirname, file), 'utf-8');
                const matches = data.match(/(?<!\d)(0[35789]\d{8})(?!\d)/g) || [];
                matches.forEach(p => {
                    if (phones.size < 1000000) phones.add(p);
                });
            } catch (e) { /* bỏ qua file lỗi */ }
        }
    }
    console.log(`[Dedup] Đã quét ${scanned} file, nạp ${phones.size.toLocaleString()} SĐT vào danh sách chặn trùng.`);
    return phones;
};

// ===== CÀO NGUỒN TIN ĐĂNG MỚI MỖI NGÀY (HTTP FETCH SONG SONG SIÊU NHANH) =====
const crawlDailyFreshHcm = async (existingPhones) => {
    console.log('🌐 [Daily Fresh HCM] Đang quét song song các sàn BĐS / Cho thuê TP.HCM...');
    let totalDailyNew = 0;

    for (const src of DAILY_FEED_SOURCES) {
        let srcNew = 0;
        const pageNums = Array.from({ length: src.pages }, (_, i) => i + 1);
        for (let i = 0; i < pageNums.length; i += 5) {
            const batch = pageNums.slice(i, i + 5);
            await Promise.all(batch.map(async (page) => {
                const url = page === 1
                    ? src.baseUrl
                    : `${src.baseUrl}${src.baseUrl.includes('?') ? '&' : '?'}page=${page}`;
                try {
                    const res = await fetch(url, {
                        headers: {
                            'User-Agent': USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)],
                            'Accept-Language': 'vi-VN,vi;q=0.9',
                        },
                        signal: AbortSignal.timeout(5000),
                    });
                    if (!res.ok) return;
                    const html = await res.text();
                    const matches = html.match(/(?<!\d)(0[35789]\d{8})(?!\d)/g) || [];
                    const fresh = [];
                    for (const p of [...new Set(matches)]) {
                        if (DAILY_BLACKLIST_PHONES.has(p)) continue;
                        if (!existingPhones.has(p)) {
                            existingPhones.add(p);
                            fresh.push(p);
                        }
                    }
                    if (fresh.length > 0) {
                        appendPhones(fresh, true);
                        srcNew += fresh.length;
                        totalDailyNew += fresh.length;
                    }
                } catch (e) { }
            }));
        }
        console.log(`  ↳ [${src.name}] +${srcNew} SĐT mới [TP.HCM]`);
    }

    console.log(`✅ [Daily Fresh HCM] Hoàn tất: +${totalDailyNew.toLocaleString()} SĐT mới tinh từ nguồn tin đăng.\n`);
    return totalDailyNew;
};

// ===== QUẢN LÝ TIẾN ĐỘ =====
const loadState = () => {
    if (fs.existsSync(STATE_FILE)) {
        try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8')); } catch (e) { }
    }
    return { completed: {} };
};

let _saveLock = false, _savePending = false;
const saveState = (state) => {
    if (_saveLock) { _savePending = true; return; }
    _saveLock = true;
    setTimeout(() => {
        try { fs.writeFileSync(STATE_FILE, JSON.stringify(state), 'utf-8'); } catch (e) { }
        _saveLock = false;
        if (_savePending) { _savePending = false; saveState(state); }
    }, 800);
};

// ===== GHI SĐT RA FILE =====
const appendPhones = (phones, isHcm) => {
    if (!phones.length) return;
    try {
        const text = phones.join('\n') + '\n';
        // 1. Luôn ghi vào file tổng hợp
        fs.appendFileSync(OUTPUT_FILE, text, 'utf-8');
        // 2. Ghi phân loại theo TP.HCM và Tỉnh
        if (isHcm) {
            fs.appendFileSync(OUTPUT_FILE_HCM, text, 'utf-8');
        } else {
            fs.appendFileSync(OUTPUT_FILE_TINH, text, 'utf-8');
        }
    } catch (e) {
        console.error('[Lỗi ghi file]', e.message);
    }
};

// ===== SINH HÀNG ĐỢI: LƯỚI GEO-GRID TP.HCM (MẶC ĐỊNH) HOẶC TOÀN BỘ (--all) =====
const INCLUDE_TRADITIONAL = process.argv.includes('--all');

const buildQueue = (keywords, locations, state) => {
    const hcmQueue = [];
    const provQueue = [];

    if (INCLUDE_TRADITIONAL) {
        const hcmLocations = locations.filter(l => l.isHcm);
        const provLocations = locations.filter(l => !l.isHcm);

        // 1. Hàng đợi địa bàn TP.HCM (phường/đường/KCN/chợ)
        const byKwHcm = {};
        for (const kw of keywords) {
            byKwHcm[kw] = hcmLocations
                .map(item => ({ query: `${kw} ${item.loc}`, isHcm: true }))
                .filter(item => !state.completed[item.query]);
        }
        let addedHcm = true;
        while (addedHcm) {
            addedHcm = false;
            for (const kw of keywords) {
                if (byKwHcm[kw].length > 0) {
                    hcmQueue.push(byKwHcm[kw].shift());
                    addedHcm = true;
                }
            }
        }

        // 2. Hàng đợi Tỉnh
        const byKwProv = {};
        for (const kw of keywords) {
            byKwProv[kw] = provLocations
                .map(item => ({ query: `${kw} ${item.loc}`, isHcm: false }))
                .filter(item => !state.completed[item.query]);
        }
        let addedProv = true;
        while (addedProv) {
            addedProv = false;
            for (const kw of keywords) {
                if (byKwProv[kw].length > 0) {
                    provQueue.push(byKwProv[kw].shift());
                    addedProv = true;
                }
            }
        }
    }

    // 1b. Mục 1: Toàn bộ 131 từ khóa trên Lưới Tọa Độ GPS TP.HCM (418 ô × 131 từ khóa)
    const byKwGeo = {};
    for (const kw of keywords) {
        byKwGeo[kw] = GEO_GRID_POINTS_HCM
            .map(pt => ({
                query: `geo:${kw}@${pt.lat},${pt.lng}`,
                kw,
                lat: pt.lat,
                lng: pt.lng,
                zoom: pt.zoom,
                isHcm: true,
                isGeo: true,
            }))
            .filter(item => !state.completed[item.query]);
    }
    let addedGeo = true;
    while (addedGeo) {
        addedGeo = false;
        for (const kw of keywords) {
            if (byKwGeo[kw].length > 0) {
                hcmQueue.push(byKwGeo[kw].shift());
                addedGeo = true;
            }
        }
    }

    // 1c. Mục 2: Lưới trung tâm mật độ cao (0.006°, zoom 17z) + Vùng ven (Củ Chi, Bình Chánh, Nhà Bè)
    const byKwExtra = {};
    for (const kw of GEO_GRID_CORE_KEYWORDS) {
        byKwExtra[kw] = GEO_GRID_EXTRA_HCM
            .map(pt => ({
                query: `geo:${kw}@${pt.lat},${pt.lng}`,
                kw,
                lat: pt.lat,
                lng: pt.lng,
                zoom: pt.zoom,
                isHcm: true,
                isGeo: true,
            }))
            .filter(item => !state.completed[item.query]);
    }
    let addedExtra = true;
    while (addedExtra) {
        addedExtra = false;
        for (const kw of GEO_GRID_CORE_KEYWORDS) {
            if (byKwExtra[kw].length > 0) {
                hcmQueue.push(byKwExtra[kw].shift());
                addedExtra = true;
            }
        }
    }

    // 2b. Mục 3: Lưới Tọa Độ GPS cho các Tỉnh/Đô thị lớn (Bình Dương, Đồng Nai, Đà Nẵng, Cần Thơ, Vũng Tàu, Nha Trang)
    const byKwProvGeo = {};
    for (const kw of GEO_GRID_CORE_KEYWORDS) {
        byKwProvGeo[kw] = GEO_GRID_POINTS_PROVINCES
            .map(pt => ({
                query: `geo:${kw}@${pt.lat},${pt.lng}`,
                kw,
                lat: pt.lat,
                lng: pt.lng,
                zoom: pt.zoom,
                isHcm: false,
                isGeo: true,
            }))
            .filter(item => !state.completed[item.query]);
    }
    let addedProvGeo = true;
    while (addedProvGeo) {
        addedProvGeo = false;
        for (const kw of GEO_GRID_CORE_KEYWORDS) {
            if (byKwProvGeo[kw].length > 0) {
                provQueue.push(byKwProvGeo[kw].shift());
                addedProvGeo = true;
            }
        }
    }

    // Đan xen chuẩn xác 50/50 (1 TP.HCM : 1 Tỉnh)
    const queue = [];
    let hIdx = 0, pIdx = 0;
    while (hIdx < hcmQueue.length || pIdx < provQueue.length) {
        if (hIdx < hcmQueue.length) queue.push(hcmQueue[hIdx++]);
        if (pIdx < provQueue.length) queue.push(provQueue[pIdx++]);
    }
    return queue;
};

// ===== CHUẨN HÓA SĐT =====
const normalizePhone = (raw) => {
    let clean = raw.replace(/[^\d+]/g, '');
    if (clean.startsWith('+84')) clean = '0' + clean.slice(3);
    else if (clean.startsWith('84') && clean.length === 11) clean = '0' + clean.slice(2);
    return MOBILE_PREFIX.test(clean) ? clean : null;
};

// ===== TẠO TAB VÀ CÀI ĐẶT CHẶN TÀI NGUYÊN + STEALTH =====
const createPage = async (browser) => {
    const page = await browser.newPage();
    page.on('error', () => { }); // Tránh Node sập khi tab bị terminate
    await page.setViewport({ width: 1200, height: 900 });

    // Xoay vòng User-Agent ngẫu nhiên tránh nhận diện 1 thiết bị cố định
    const ua = USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
    await page.setUserAgent(ua);

    // Stealth: Xóa cờ navigator.webdriver và giả lập trình duyệt thật
    await page.evaluateOnNewDocument(() => {
        Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
        Object.defineProperty(navigator, 'languages', { get: () => ['vi-VN', 'vi', 'en-US', 'en'] });
        Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
        window.chrome = { runtime: {}, loadTimes: () => { }, csi: () => { }, app: {} };
    });

    // Chặn tài nguyên không cần thiết
    await page.setRequestInterception(true);
    page.on('request', (req) => {
        try {
            if (req.isInterceptResolutionHandled && req.isInterceptResolutionHandled()) return;
            const type = req.resourceType();
            const url = req.url().toLowerCase();
            if (BLOCK_TYPES.has(type)) return req.abort().catch(() => { });
            if (BLOCK_DOMAINS.some(d => url.includes(d))) return req.abort().catch(() => { });
            req.continue().catch(() => { });
        } catch (e) { }
    });

    return page;
};

// ===== BỘ ĐIỀU PHỐI BLOCK TẬP TRUNG (RÚT GỌN 25S CỐ ĐỊNH) =====
let isBlocked = false;
const COOLDOWN_DURATION_MS = 25000; // Rút ngắn cố định xuống 25 giây (thay vì 150s)
let cooldownResolver = null;
let cooldownPromise = null;

const notifyBlock = async (workerId) => {
    if (isBlocked) {
        return cooldownPromise;
    }
    isBlocked = true;

    console.log(`\n╔══════════════════════════════════════════════════════════════╗`);
    console.log(`║ 🛡️  [T${workerId}] GOOGLE RATE-LIMIT: Tự động hạ nhiệt ${COOLDOWN_DURATION_MS / 1000}s...      ║`);
    console.log(`║    (Đã giảm từ 150s xuống 25s. Tự động khôi phục chạy tiếp)   ║`);
    console.log(`╚══════════════════════════════════════════════════════════════╝\n`);

    cooldownPromise = new Promise((resolve) => {
        cooldownResolver = resolve;
    });

    setTimeout(() => {
        console.log(`\n⚡ [Hệ thống] Hết 25s hạ nhiệt, tự động khôi phục toàn bộ luồng...`);
        isBlocked = false;
        if (cooldownResolver) cooldownResolver();
    }, COOLDOWN_DURATION_MS);

    return cooldownPromise;
};

const waitIfBlocked = async () => {
    if (isBlocked && cooldownPromise) {
        await cooldownPromise;
    }
};

const isBlockedPage = (url, content) => {
    return (
        url.includes('google.com/sorry') ||
        url.includes('/sorry/index') ||
        content.includes('unusual traffic') ||
        content.includes('not a robot') ||
        content.includes('Our systems have detected')
    );
};

// ===== TIỆN ÍCH CHỐNG TREO =====
const withTimeout = (promise, ms, label = 'Timeout') => {
    let timer;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(label)), ms);
        })
    ]).finally(() => clearTimeout(timer));
};

const safeClosePage = async (page) => {
    if (!page) return;
    try {
        await withTimeout(page.close().catch(() => { }), 2000, 'ClosePageTimeout');
    } catch (e) { }
};

// ===== CÀO 1 TRUY VẤN =====
const crawlQuery = async (page, queryItem, existingPhones, workerId) => {
    const { query, isHcm, isGeo, kw, lat, lng, zoom } = queryItem;
    // Nếu là truy vấn Geo-Grid GPS thì ép Google Maps zoom vào đúng tọa độ @lat,lng,16z/17z
    const searchUrl = isGeo
        ? `https://www.google.com/maps/search/${encodeURIComponent(kw)}/@${lat},${lng},${zoom || '16z'}?hl=vi`
        : (Math.random() > 0.5
            ? `https://www.google.com/maps/search/${encodeURIComponent(query)}/`
            : `https://maps.google.com/maps?q=${encodeURIComponent(query)}&hl=vi`);

    // Hứng dữ liệu SĐT từ các gói tin XHR/API ngầm của Google Maps
    const xhrChunks = [];
    const onResponse = async (res) => {
        try {
            const url = res.url();
            if (
                url.includes('tbm=map') ||
                url.includes('maps/preview/') ||
                url.includes('maps/rpc/') ||
                (url.includes('/search?') && url.includes('google.com'))
            ) {
                const status = res.status();
                if (status >= 200 && status < 300) {
                    const text = await res.text().catch(() => '');
                    if (text && text.length < 2000000) {
                        xhrChunks.push(text);
                    }
                }
            }
        } catch (e) { }
    };
    page.on('response', onResponse);

    try {
        const allCandidates = await withTimeout((async () => {
            await page.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: PAGE_TIMEOUT_MS });

            // Kiểm tra bị block / CAPTCHA
            const currentUrl = page.url();
            const bodyText = await page.evaluate(() => document.body.innerText || '').catch(() => '');
            if (isBlockedPage(currentUrl, bodyText.toLowerCase())) {
                try {
                    const client = await page.target().createCDPSession();
                    await client.send('Network.clearBrowserCookies');
                    await client.send('Network.clearBrowserCache');
                } catch (e) { }

                await notifyBlock(workerId);
                throw new Error('BLOCKED');
            }

            // Chờ panel kết quả xuất hiện (rút ngắn còn 2.5s)
            await page.waitForSelector('.Nv2PK, [role="main"]', { timeout: 2500 }).catch(() => { });

            // Cuộn sâu tối đa 8 lần để tải nhiều kết quả (tự dừng sớm nếu chạm đáy)
            await page.evaluate(async () => {
                const getFeed = () => {
                    const feed = document.querySelector('div[role="feed"]');
                    if (feed) return feed;
                    return Array.from(document.querySelectorAll('div')).find(d => {
                        const s = window.getComputedStyle(d);
                        return (s.overflowY === 'scroll' || s.overflowY === 'auto') &&
                            d.scrollHeight > d.clientHeight;
                    });
                };
                const container = getFeed();
                if (container) {
                    let last = 0;
                    for (let i = 0; i < 8; i++) {
                        if (container.scrollHeight === last) break;
                        last = container.scrollHeight;
                        container.scrollTop = container.scrollHeight;
                        await new Promise(r => setTimeout(r, 180));
                    }
                } else {
                    window.scrollBy(0, 800);
                }
            });

            await delay(200);

            // Trích xuất từ DOM: tel: links + aria-label + innerText
            const rawText = await page.evaluate(() => {
                const text = document.body.innerText || '';
                const telLinks = Array.from(document.querySelectorAll('a[href^="tel:"]'))
                    .map(a => a.getAttribute('href').replace('tel:', ''));
                const ariaPhones = Array.from(document.querySelectorAll('[aria-label*="0"], [aria-label*="+84"]'))
                    .map(el => el.getAttribute('aria-label') || '');
                return text + '\n' + telLinks.join('\n') + '\n' + ariaPhones.join('\n');
            });

            const combinedText = rawText + '\n' + xhrChunks.join('\n');
            const candidates = [...new Set(
                (combinedText.match(PHONE_REGEX_RAW) || []).map(normalizePhone).filter(Boolean)
            )];

            // Click DOM trực tiếp vào tối đa 4 thẻ chưa hiện SĐT trên list view (không bao giờ treo CDP)
            try {
                const missingIndices = await page.evaluate(() => {
                    const regex = /(?:\+84|0)[\d\s.\-()]{8,15}\d/;
                    const cards = Array.from(document.querySelectorAll('.Nv2PK'));
                    const indices = [];
                    for (let i = 0; i < cards.length && indices.length < 4; i++) {
                        if (!regex.test(cards[i].innerText || '')) {
                            indices.push(i);
                        }
                    }
                    return indices;
                }).catch(() => []);

                for (const idx of missingIndices) {
                    const clicked = await page.evaluate((i) => {
                        const card = document.querySelectorAll('.Nv2PK')[i];
                        if (!card) return false;
                        const link = card.querySelector('a.hfpxzc') || card;
                        link.click();
                        return true;
                    }, idx).catch(() => false);
                    if (!clicked) continue;
                    await delay(180);
                    const detailText = await page.evaluate(() => document.body.innerText || '').catch(() => '');
                    const detailPhones = (detailText.match(PHONE_REGEX_RAW) || []).map(normalizePhone).filter(Boolean);
                    for (const dp of detailPhones) {
                        if (!candidates.includes(dp)) candidates.push(dp);
                    }
                }
            } catch (clickErr) { }

            return candidates;
        })(), PAGE_TIMEOUT_MS + 4000, 'Timeout');

        const newPhones = [];
        for (const p of allCandidates) {
            if (!existingPhones.has(p)) {
                existingPhones.add(p);
                newPhones.push(p);
            }
        }

        const tag = isHcm ? 'TP.HCM' : 'Tỉnh';
        if (newPhones.length > 0) {
            appendPhones(newPhones, isHcm);
            console.log(`[T${workerId}] ✅ +${newPhones.length} mới [${tag}] (${allCandidates.length} trên Maps) | "${query}"`);
        } else if (allCandidates.length > 0) {
            console.log(`[T${workerId}] 🔁 ${allCandidates.length} SĐT đều đã có [${tag}] | "${query}"`);
        } else {
            console.log(`[T${workerId}] ⚪ Không tìm thấy SĐT [${tag}] | "${query}"`);
        }

        return { count: newPhones.length, isHcm };

    } catch (err) {
        throw err;
    } finally {
        page.off('response', onResponse);
    }
};

// ===== MAIN =====
(async () => {
    try {
        console.log('');
    console.log('╔══════════════════════════════════════════════════════════════╗');
    console.log('║         🚀 SUPERCRAWL - THU THẬP SĐT HỘ KINH DOANH         ║');
    console.log('║        Google Maps | Đà Nẵng -> Miền Nam & Miền Tây         ║');
    console.log('╚══════════════════════════════════════════════════════════════╝');
    console.log('');

    const existingPhones = loadExistingPhones();
    const state = loadState();

    // Bước 1: Quét nhanh các nguồn tin đăng mới mỗi ngày tại TP.HCM (siêu nhẹ, không cần Chrome)
    const dailyNew = await crawlDailyFreshHcm(existingPhones);

    const allQueries = buildQueue(KEYWORDS, LOCATIONS, state);
    const totalQueries = allQueries.length;

    if (totalQueries === 0) {
        console.log('✅ Tất cả truy vấn Google Maps đã hoàn thành. Xóa supercrawl_state.json để chạy lại từ đầu.');
        return;
    }

    console.log(`[Cấu hình] Lưới GPS TP.HCM (${GEO_GRID_POINTS_HCM.length} ô × ${KEYWORDS.length} từ khóa + ${GEO_GRID_EXTRA_HCM.length} ô siết hẻm/vùng ven) & Tỉnh (${GEO_GRID_POINTS_PROVINCES.length} ô)`);
    console.log(`[Queue] Còn ${totalQueries.toLocaleString()} truy vấn Google Maps chưa xử lý`);
    console.log(`[Cơ chế] Chạy ${CONCURRENCY} luồng song song | Chu kỳ tái tạo Browser mỗi ${CYCLE_QUERIES} truy vấn để xả 100% RAM`);
    console.log('');

    let queryIndex = 0;
    let totalNew = dailyNew;
    let totalNewHcm = dailyNew;
    let totalNewTinh = 0;
    let cycleNumber = 0;
    const startTime = Date.now();

    while (queryIndex < allQueries.length) {
        cycleNumber++;
        const cycleTarget = Math.min(queryIndex + CYCLE_QUERIES, allQueries.length);
        const cycleRemaining = cycleTarget - queryIndex;

        console.log(`\n========================================================================`);
        console.log(`🚀 [CHU KỲ ${cycleNumber}] Khởi động Chrome mới (${CONCURRENCY} luồng) | Xử lý ${cycleRemaining} truy vấn (từ #${queryIndex + 1} -> #${cycleTarget}/${totalQueries})...`);
        console.log(`========================================================================\n`);

        const browser = await puppeteer.launch({
            headless: 'new',
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--disable-gpu',
                '--disable-accelerated-2d-canvas',
                '--window-size=1200,900',
                '--disable-blink-features=AutomationControlled',
                '--disable-background-timer-throttling',
                '--disable-backgrounding-occluded-windows',
                '--js-flags=--max-old-space-size=512',
            ]
        });

        const getNext = () => (queryIndex < cycleTarget && queryIndex < allQueries.length) ? allQueries[queryIndex++] : null;

        // Worker: mỗi worker quản lý 1 tab trong suốt chu kỳ hiện tại
        const runWorker = async (workerId) => {
            let page = await withTimeout(createPage(browser), 10000, 'CreatePageTimeout').catch(() => null);
            let handled = 0;

            while (true) {
                // Chờ nếu hệ thống đang hạ nhiệt block
                await waitIfBlocked();

                const queryItem = getNext();
                if (!queryItem) break;

                if (!page) {
                    page = await withTimeout(createPage(browser), 10000, 'CreatePageTimeout').catch(() => null);
                    if (!page) {
                        allQueries.push(queryItem);
                        await delay(2000);
                        continue;
                    }
                }

                handled++;

                // Tái tạo tab định kỳ để tránh rò rỉ bộ nhớ trong chu kỳ
                if (handled > 1 && handled % TAB_RECYCLE_AFTER === 0) {
                    await safeClosePage(page);
                    page = await withTimeout(createPage(browser), 10000, 'CreatePageTimeout').catch(() => null);
                    console.log(`[T${workerId}] ♻️  Tái tạo tab sau ${handled} truy vấn`);
                }

                try {
                    const res = await crawlQuery(page, queryItem, existingPhones, workerId);
                    const n = res ? res.count : 0;
                    totalNew += n;
                    if (queryItem.isHcm) {
                        totalNewHcm += n;
                    } else {
                        totalNewTinh += n;
                    }

                    // Log tiến độ tổng thể mỗi 20 truy vấn
                    if (queryIndex % 20 === 0) {
                        const elapsed = (Date.now() - startTime) / 1000 / 60;
                        const rate = elapsed > 0 ? Math.round(totalNew / elapsed) : 0;
                        console.log(`\n📊 Tiến độ: ${queryIndex}/${totalQueries} (${Math.round(queryIndex / totalQueries * 100)}%) | +${totalNew} mới (+${totalNewHcm} HCM, +${totalNewTinh} Tỉnh) | ~${rate} số/phút\n`);
                    }

                    state.completed[queryItem.query] = true;
                    saveState(state);

                    // Chờ nếu đang trong trạng thái bị block
                    await waitIfBlocked();

                    // Delay ngẫu nhiên tự nhiên
                    await delay(DELAY_MIN + Math.floor(Math.random() * (DELAY_MAX - DELAY_MIN)));

                } catch (err) {
                    const msg = err.message || '';
                    if (msg === 'BLOCKED') {
                        // Đưa lại query vào cuối hàng đợi để cào lại
                        allQueries.push(queryItem);
                        await waitIfBlocked();
                    } else {
                        console.error(`[T${workerId}] ⚠️  Lỗi: ${msg.slice(0, 80)}`);
                    }
                    await safeClosePage(page);
                    page = await withTimeout(createPage(browser), 10000, 'CreatePageTimeout').catch(() => null);
                    await delay(1000);
                }
            }

            await safeClosePage(page);
        };

        // Khởi động N workers song song, trễ nhẹ để tránh tất cả cùng khởi động 1 lúc
        const workers = [];
        for (let i = 1; i <= CONCURRENCY; i++) {
            workers.push(runWorker(i));
            await delay(300);
        }

        await Promise.all(workers);

        try { await withTimeout(browser.close().catch(() => { }), 5000, 'CloseBrowserTimeout'); } catch (e) { }

        if (queryIndex < allQueries.length) {
            console.log(`\n♻️  [Chu kỳ ${cycleNumber}] Đã đóng Chrome, giải phóng 100% RAM rác. Tự động nghỉ 3s trước chu kỳ mới...\n`);
            await delay(3000);
        }
    }

    // Đếm số dòng cuối của từng file
    const countLines = (filePath) => {
        if (!fs.existsSync(filePath)) return 0;
        return fs.readFileSync(filePath, 'utf-8').split('\n').filter(l => l.trim()).length;
    };

    const finalTotal = countLines(OUTPUT_FILE);
    const finalHcm = countLines(OUTPUT_FILE_HCM);
    const finalTinh = countLines(OUTPUT_FILE_TINH);

    const elapsed = Math.round((Date.now() - startTime) / 1000 / 60);
    console.log('');
    console.log('╔══════════════════════════════════════════════════════════════╗');
    console.log('║                   🎉 HOÀN THÀNH CHIẾN DỊCH                  ║');
    console.log('╚══════════════════════════════════════════════════════════════╝');
    console.log(`  ⏱️   Thời gian chạy: ${elapsed} phút`);
    console.log(`  📱  SĐT mới thu được đợt này: ${totalNew.toLocaleString()} (HCM: ${totalNewHcm.toLocaleString()} | Tỉnh: ${totalNewTinh.toLocaleString()})`);
    console.log(`  📄  Tổng tích lũy trong ${OUTPUT_FILE}: ${finalTotal.toLocaleString()}`);
    console.log(`  📍  Tổng tích lũy trong ${OUTPUT_FILE_HCM}: ${finalHcm.toLocaleString()}`);
    console.log(`  🌐  Tổng tích lũy trong ${OUTPUT_FILE_TINH}: ${finalTinh.toLocaleString()}`);
    console.log('');

    // Xóa state khi hoàn thành toàn bộ
    if (queryIndex >= allQueries.length && fs.existsSync(STATE_FILE)) {
        fs.unlinkSync(STATE_FILE);
        console.log(`[State] Đã xóa ${STATE_FILE} (hoàn thành toàn bộ).`);
    }
    } catch (fatalErr) {
        console.error('[FATAL]', fatalErr.message || fatalErr);
        process.exit(1);
    }
})();
