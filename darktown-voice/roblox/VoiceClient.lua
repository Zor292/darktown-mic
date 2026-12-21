-- Voice panel: link code, microphone, distance, radio and calls.
local Players = game:GetService("Players")
local RS = game:GetService("ReplicatedStorage")
local UIS = game:GetService("UserInputService")
local GuiService = game:GetService("GuiService")
local me = Players.LocalPlayer

local MUTE_KEY = Enum.KeyCode.Z
local LEVEL_KEY = Enum.KeyCode.H
local LEVELS = { "همس", "عادي", "صراخ" }

-- The server script creates this folder only when voice is switched on.
local remotes = RS:WaitForChild("VoiceRemotes", 60)
if not remotes then return end
local getCode = remotes:WaitForChild("GetCode")
local action = remotes:WaitForChild("Action")

local C = {
	bg = Color3.fromRGB(24, 20, 34), row = Color3.fromRGB(42, 36, 58), text = Color3.fromRGB(242, 238, 249),
	soft = Color3.fromRGB(171, 162, 191), main = Color3.fromRGB(122, 61, 230), on = Color3.fromRGB(46, 150, 100), bad = Color3.fromRGB(180, 55, 65),
}
local font = Font.new("rbxassetid://12187377588", Enum.FontWeight.Medium)
local muted, level, freq, callState = false, 2, nil, nil

local function make(class, props, parent)
	local o = Instance.new(class)
	for k, v in props do o[k] = v end
	o.Parent = parent
	return o
end
local function corner(o, r) make("UICorner", { CornerRadius = UDim.new(0, r or 8) }, o) return o end
local order = 0
local function nextOrder() order += 1 return order end
local function label(parent, text, size, color)
	return make("TextLabel", {
		Size = UDim2.new(1, 0, 0, 0), AutomaticSize = Enum.AutomaticSize.Y, BackgroundTransparency = 1, Text = text,
		TextColor3 = color or C.text, TextSize = size or 16, FontFace = font, TextWrapped = true,
		TextXAlignment = Enum.TextXAlignment.Right, LayoutOrder = nextOrder(),
	}, parent)
end
local function button(parent, text, color, size)
	return corner(make("TextButton", {
		Size = size or UDim2.new(1, 0, 0, 40), BackgroundColor3 = color or C.row, Text = text, TextColor3 = C.text,
		TextSize = 16, FontFace = font, AutoButtonColor = true, LayoutOrder = nextOrder(),
	}, parent))
end
local function row(parent)
	local f = make("Frame", { Size = UDim2.new(1, 0, 0, 40), BackgroundTransparency = 1, LayoutOrder = nextOrder() }, parent)
	make("UIListLayout", { FillDirection = Enum.FillDirection.Horizontal, Padding = UDim.new(0, 8), SortOrder = Enum.SortOrder.LayoutOrder }, f)
	return f
end

local gui = make("ScreenGui", { Name = "VoiceGui", ResetOnSpawn = false, DisplayOrder = 20 }, me:WaitForChild("PlayerGui"))
local icon = corner(make("TextButton", {
	Name = "Mic", Size = UDim2.fromOffset(74, 40), Position = UDim2.new(0, 10, 0.42, 0), AnchorPoint = Vector2.new(0, 0.5),
	BackgroundColor3 = C.bg, BackgroundTransparency = 0.15, Text = "المايك", TextColor3 = C.text, TextSize = 15, FontFace = font,
}, gui))
local dot = corner(make("Frame", { Size = UDim2.fromOffset(9, 9), Position = UDim2.new(1, -4, 0, -4), BackgroundColor3 = C.bad, BorderSizePixel = 0 }, icon), 9)

local panel = corner(make("ScrollingFrame", {
	Name = "Panel", Size = UDim2.new(0, 310, 0.8, 0), Position = UDim2.fromScale(0.5, 0.5), AnchorPoint = Vector2.new(0.5, 0.5),
	BackgroundColor3 = C.bg, BorderSizePixel = 0, Visible = false, ScrollBarThickness = 4, CanvasSize = UDim2.new(),
	AutomaticCanvasSize = Enum.AutomaticSize.Y, Active = true,
}, gui), 12)
make("UISizeConstraint", { MaxSize = Vector2.new(310, 470) }, panel)
make("UIPadding", { PaddingTop = UDim.new(0, 16), PaddingBottom = UDim.new(0, 16), PaddingLeft = UDim.new(0, 16), PaddingRight = UDim.new(0, 16) }, panel)
make("UIListLayout", { Padding = UDim.new(0, 10), SortOrder = Enum.SortOrder.LayoutOrder }, panel)

label(panel, "المايك", 21)
local info = label(panel, "", 15, C.soft)
local codeBox = corner(make("TextBox", { -- a TextBox so the code can be selected and copied
	Size = UDim2.new(1, 0, 0, 52), BackgroundColor3 = C.row, Text = "", TextColor3 = C.text, TextSize = 28,
	Font = Enum.Font.RobotoMono, ClearTextOnFocus = false, LayoutOrder = nextOrder(),
}, panel))
local newCode = button(panel, "كود جديد")

local controls = make("Frame", { Size = UDim2.new(1, 0, 0, 0), AutomaticSize = Enum.AutomaticSize.Y, BackgroundTransparency = 1, LayoutOrder = nextOrder() }, panel)
make("UIListLayout", { Padding = UDim.new(0, 10), SortOrder = Enum.SortOrder.LayoutOrder }, controls)
local muteBtn = button(controls, "")
label(controls, "مدى الصوت (H)", 14, C.soft)
local levelRow = row(controls)
local levelBtns = {}
for i = #LEVELS, 1, -1 do levelBtns[i] = button(levelRow, LEVELS[i], C.row, UDim2.new(1 / 3, -6, 1, 0)) end
label(controls, "تردد الراديو (1 إلى 999)", 14, C.soft)
local freqRow = row(controls)
local freqBtn = button(freqRow, "دخول", C.main, UDim2.new(0.4, -4, 1, 0))
local freqBox = corner(make("TextBox", {
	Size = UDim2.new(0.6, -4, 1, 0), BackgroundColor3 = C.row, Text = "", PlaceholderText = "مثال 100", TextColor3 = C.text,
	TextSize = 17, FontFace = font, ClearTextOnFocus = false, LayoutOrder = nextOrder(),
}, freqRow))
label(controls, "اتصل بلاعب", 14, C.soft)
local people = make("Frame", { Size = UDim2.new(1, 0, 0, 0), AutomaticSize = Enum.AutomaticSize.Y, BackgroundTransparency = 1, LayoutOrder = nextOrder() }, controls)
make("UIListLayout", { Padding = UDim.new(0, 6), SortOrder = Enum.SortOrder.LayoutOrder }, people)
order = 1000
local closeBtn = button(panel, "إغلاق")

local callBar = corner(make("Frame", {
	Size = UDim2.fromOffset(280, 100), Position = UDim2.new(0.5, 0, 0, 14), AnchorPoint = Vector2.new(0.5, 0),
	BackgroundColor3 = C.bg, Visible = false, BorderSizePixel = 0,
}, gui), 12)
local callText = make("TextLabel", {
	Size = UDim2.new(1, -24, 0, 40), Position = UDim2.fromOffset(12, 6), BackgroundTransparency = 1, TextColor3 = C.text,
	TextSize = 17, FontFace = font, Text = "", TextTruncate = Enum.TextTruncate.AtEnd,
}, callBar)
local accept = button(callBar, "رد", C.on, UDim2.new(0.5, -16, 0, 40))
accept.Position = UDim2.new(0.5, 4, 0, 50)
local hang = button(callBar, "إنهاء", C.bad, UDim2.new(1, -24, 0, 40))

local function linked() return me:GetAttribute("VoiceLinked") == true end
local function paint()
	local on = linked()
	dot.BackgroundColor3 = not on and C.bad or muted and Color3.fromRGB(214, 160, 50) or C.on
	info.Text = on and "المايك متصل. خل صفحة المايك مفتوحة في المتصفح." or "اكتب هذا الكود في صفحة المايك. صالح 10 دقايق."
	codeBox.Visible, newCode.Visible, controls.Visible = not on, not on, on
	muteBtn.Text = muted and "فتح المايك (Z)" or "كتم المايك (Z)"
	muteBtn.BackgroundColor3 = muted and C.bad or C.on
	for i, b in levelBtns do b.BackgroundColor3 = i == level and C.main or C.row end
	freqBtn.Text = freq and "خروج" or "دخول"
	freqBtn.BackgroundColor3 = freq and C.bad or C.main
	freqBox.TextEditable = freq == nil
end

local shownCode = ""
codeBox:GetPropertyChangedSignal("Text"):Connect(function()
	if codeBox.Text ~= shownCode then codeBox.Text = shownCode end
end)
local function setCode(t) shownCode = t codeBox.Text = t end
local asking = false
local function askCode()
	if asking or linked() then return end
	asking = true
	setCode("...")
	local ok, code = pcall(getCode.InvokeServer, getCode)
	setCode(ok and type(code) == "string" and code or "حاول بعد شوي")
	asking = false
end

local function listPeople()
	for _, c in people:GetChildren() do if c:IsA("GuiButton") then c:Destroy() end end
	for _, p in Players:GetPlayers() do
		if p ~= me and p:GetAttribute("VoiceLinked") then
			local b = button(people, p.DisplayName)
			b.Activated:Connect(function() action:FireServer("call", p.UserId) end)
		end
	end
end
local function open(on)
	panel.Visible = on
	if on then
		paint()
		listPeople()
		if UIS.GamepadEnabled and not UIS.MouseEnabled then GuiService.SelectedObject = linked() and muteBtn or newCode end
		if not linked() then task.spawn(askCode) end
	elseif GuiService.SelectedObject and GuiService.SelectedObject:IsDescendantOf(gui) then
		GuiService.SelectedObject = nil
	end
end
local function setMuted(on)
	muted = on
	action:FireServer("mute", on)
	paint()
end
local function setLevel(n)
	level = n
	action:FireServer("level", n)
	paint()
end

icon.Activated:Connect(function() open(not panel.Visible) end)
closeBtn.Activated:Connect(function() open(false) end)
newCode.Activated:Connect(askCode)
muteBtn.Activated:Connect(function() setMuted(not muted) end)
for i, b in levelBtns do b.Activated:Connect(function() setLevel(i) end) end
freqBtn.Activated:Connect(function()
	if freq then
		freq = nil
		action:FireServer("freq", nil)
	else
		local n = tonumber(freqBox.Text)
		if not n or n % 1 ~= 0 or n < 1 or n > 999 then freqBox.Text = "" return end
		freq = n
		action:FireServer("freq", n)
	end
	paint()
end)
accept.Activated:Connect(function() action:FireServer("accept") end)
hang.Activated:Connect(function() action:FireServer("hangup") end)

UIS.InputBegan:Connect(function(input, used)
	if used or not linked() then return end
	if input.KeyCode == MUTE_KEY then
		setMuted(not muted)
	elseif input.KeyCode == LEVEL_KEY then
		setLevel(level % #LEVELS + 1)
		icon.Text = LEVELS[level]
		task.delay(1.2, function() icon.Text = "المايك" end)
	end
end)

local WHY = { busy = "مشغول", off = "مايكه مو متصل", noanswer = "ما رد", left = "انقطع الاتصال", ["end"] = "انتهت المكالمة" }
action.OnClientEvent:Connect(function(what, data)
	if what ~= "call" or type(data) ~= "table" then return end
	callState = data.state
	local ring = data.state == "ring"
	callBar.Visible = true
	accept.Visible = ring
	hang.Visible = data.state ~= "ended"
	hang.Text = ring and "رفض" or "إنهاء"
	hang.Size = ring and UDim2.new(0.5, -16, 0, 40) or UDim2.new(1, -24, 0, 40)
	hang.Position = UDim2.fromOffset(12, 50)
	local name = data.name or ""
	callText.Text = ring and "مكالمة من " .. name or data.state == "wait" and "يتصل بـ " .. name
		or data.state == "on" and "مكالمة مع " .. name or WHY[data.why] or WHY["end"]
	if data.state == "ended" then
		task.delay(2, function() if callState == "ended" then callBar.Visible = false end end)
	elseif UIS.GamepadEnabled and not UIS.MouseEnabled and ring then
		GuiService.SelectedObject = accept
	end
	if data.state == "ended" and GuiService.SelectedObject and GuiService.SelectedObject:IsDescendantOf(callBar) then
		GuiService.SelectedObject = nil
	end
end)

-- small mark above whoever is talking
local function watch(p)
	local mark
	local function update()
		if mark then mark:Destroy() mark = nil end
		local head = p.Character and p.Character:FindFirstChild("Head")
		if p ~= me and head and p:GetAttribute("VoiceTalking") then
			mark = make("BillboardGui", { Size = UDim2.fromOffset(14, 14), StudsOffset = Vector3.new(0, 2.4, 0), MaxDistance = 40, Adornee = head, ResetOnSpawn = false }, gui)
			corner(make("Frame", { Size = UDim2.fromScale(1, 1), BackgroundColor3 = C.on, BorderSizePixel = 0 }, mark), 14)
		end
	end
	p:GetAttributeChangedSignal("VoiceTalking"):Connect(update)
	p.AncestryChanged:Connect(function() if not p.Parent and mark then mark:Destroy() mark = nil end end)
	p:GetAttributeChangedSignal("VoiceLinked"):Connect(function()
		if p == me then
			if linked() and panel.Visible and GuiService.SelectedObject == newCode then GuiService.SelectedObject = muteBtn end
			if not linked() and panel.Visible then task.spawn(askCode) end
			paint()
		end
		if panel.Visible then listPeople() end
	end)
end
Players.PlayerAdded:Connect(watch)
for _, p in Players:GetPlayers() do watch(p) end

paint()
