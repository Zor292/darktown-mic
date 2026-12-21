-- Voice: sends positions to the voice server, hands out codes, and runs calls and radio channels.
local HttpService = game:GetService("HttpService")
local Players = game:GetService("Players")
local RS = game:GetService("ReplicatedStorage")
local Config = require(game:GetService("ServerStorage"):WaitForChild("VoiceConfig"))

if not Config.Enabled then return end
local url = string.gsub(Config.Url or "", "/+$", "")
if not string.match(url, "^https://") then
	warn("[Voice] VoiceConfig.Url must start with https://")
	return
end

local key = Config.Key
local okSecret, secret = pcall(function() return HttpService:GetSecret(Config.SecretName) end)
if okSecret and secret then key = secret end
if key == nil or key == "" then
	warn("[Voice] No API key: add the secret in Creator Hub or fill VoiceConfig.Key")
	return
end

local folder = Instance.new("Folder")
folder.Name = "VoiceRemotes"
local function make(class, name)
	local r = Instance.new(class)
	r.Name = name
	r.Parent = folder
	return r
end
local getCode = make("RemoteFunction", "GetCode")
local action = make("RemoteEvent", "Action")

local LEVELS = #Config.Reach
local state = {} -- [player] = { muted, level, freq, call, ring, pos, look, code, codeAt, last }
local calls = {} -- [callId] = { a, b, on }
local nextCall = 0

local function post(path, body)
	local ok, res = pcall(function()
		return HttpService:RequestAsync({
			Url = url .. path,
			Method = "POST",
			Headers = { ["Content-Type"] = "application/json", ["x-api-key"] = key },
			Body = HttpService:JSONEncode(body),
		})
	end)
	if not ok then return nil, tostring(res) end
	if not res.Success then return nil, "HTTP " .. res.StatusCode end
	local okJson, data = pcall(HttpService.JSONDecode, HttpService, res.Body)
	if not okJson or type(data) ~= "table" then return nil, "bad answer" end
	return data
end

local function add(player)
	if state[player] then return end
	state[player] = { muted = false, level = math.min(2, LEVELS), last = {} }
	player:SetAttribute("VoiceLinked", false)
	player:SetAttribute("VoiceTalking", false)
end

-- true when the player repeats an action faster than `gap` seconds
local function tooFast(s, name, gap)
	local now = os.clock()
	if s.last[name] and now - s.last[name] < gap then return true end
	s.last[name] = now
	return false
end

local function endCall(id, why)
	local c = calls[id]
	if not c then return end
	calls[id] = nil
	for _, p in { c.a, c.b } do
		local s = state[p]
		if s and s.call == id then
			s.call = nil
			action:FireClient(p, "call", { state = "ended", why = why })
		end
	end
end

local function startCall(player, userId)
	local s = state[player]
	local other = type(userId) == "number" and Players:GetPlayerByUserId(userId)
	local o = other and state[other]
	if s.call or not o or other == player then return end
	if not player:GetAttribute("VoiceLinked") then return end
	if not other:GetAttribute("VoiceLinked") then
		action:FireClient(player, "call", { state = "ended", why = "off" })
		return
	end
	if o.call then
		action:FireClient(player, "call", { state = "ended", why = "busy" })
		return
	end
	nextCall += 1
	local id = nextCall
	calls[id] = { a = player, b = other, on = false }
	s.call, o.call = id, id
	action:FireClient(player, "call", { state = "wait", name = other.DisplayName })
	action:FireClient(other, "call", { state = "ring", name = player.DisplayName })
	task.delay(Config.RingTime, function()
		if calls[id] and not calls[id].on then endCall(id, "noanswer") end
	end)
end

getCode.OnServerInvoke = function(player)
	local s = state[player]
	if not s then return nil end
	if s.code and os.clock() - s.codeAt < 300 and not player:GetAttribute("VoiceLinked") then return s.code end
	if tooFast(s, "code", 3) then return nil end
	local data, err = post("/api/code", { u = player.UserId, n = player.DisplayName })
	if not data or type(data.code) ~= "string" then
		warn("[Voice] code: " .. tostring(err))
		return nil
	end
	s.code, s.codeAt = data.code, os.clock()
	return data.code
end

action.OnServerEvent:Connect(function(player, what, value)
	local s = state[player]
	if not s then return end
	if what == "mute" then
		s.muted = value == true
	elseif what == "level" then
		if type(value) == "number" and value % 1 == 0 and value >= 1 and value <= LEVELS then s.level = value end
	elseif what == "freq" then
		if value == nil then
			s.freq = nil
		elseif type(value) == "number" and value % 1 == 0 and value >= 1 and value <= 999 then
			s.freq = value
		end
	elseif what == "call" then
		if not tooFast(s, "call", 2) then startCall(player, value) end
	elseif what == "accept" then
		local c = s.call and calls[s.call]
		if c and c.b == player and not c.on then
			c.on = true
			action:FireClient(c.a, "call", { state = "on", name = c.b.DisplayName })
			action:FireClient(c.b, "call", { state = "on", name = c.a.DisplayName })
		end
	elseif what == "hangup" then
		if s.call then endCall(s.call, "end") end
	end
end)

Players.PlayerAdded:Connect(add)
for _, p in Players:GetPlayers() do add(p) end
Players.PlayerRemoving:Connect(function(player)
	local s = state[player]
	if s and s.call then endCall(s.call, "left") end
	state[player] = nil
end)
folder.Parent = RS

local job = game.JobId ~= "" and game.JobId or HttpService:GenerateGUID(false)
local function round(n) return math.round(n * 10) / 10 end
local function snapshot()
	local list = {}
	for player, s in state do
		local root = player.Character and player.Character:FindFirstChild("HumanoidRootPart")
		if root then
			local p, l = root.Position, root.CFrame.LookVector
			s.pos = { round(p.X), round(p.Y), round(p.Z) }
			s.look = { round(l.X), round(l.Z) }
		end
		if s.pos then -- while respawning the last known place is used
			local channels = {}
			if s.call and calls[s.call] and calls[s.call].on then table.insert(channels, job .. ":c" .. s.call) end
			if s.freq then table.insert(channels, job .. ":f" .. s.freq) end
			table.insert(list, {
				u = player.UserId, n = player.DisplayName, p = s.pos, l = s.look,
				r = Config.Reach[s.level], m = s.muted, c = channels,
			})
		end
	end
	return list
end

local failed = 0
while true do
	local list = snapshot()
	local anyLinked = false
	if #list > 0 then
		local data, err = post("/api/sync", { job = job, players = list })
		local linked, talking = {}, {}
		if data then
			failed = 0
			for _, u in data.linked or {} do linked[u] = true end
			for _, u in data.talking or {} do talking[u] = true end
		else
			failed += 1
			if failed == 1 or failed % 20 == 0 then warn("[Voice] sync: " .. tostring(err)) end
		end
		if data or failed >= 5 then -- one lost request must not flash "disconnected"
			for player, s in state do
				local on = linked[player.UserId] == true
				if on then anyLinked = true end
				if player:GetAttribute("VoiceLinked") ~= on then player:SetAttribute("VoiceLinked", on) end
				local t = talking[player.UserId] == true
				if player:GetAttribute("VoiceTalking") ~= t then player:SetAttribute("VoiceTalking", t) end
				if not on and s.call then endCall(s.call, "left") end
			end
		else
			anyLinked = true
		end
	end
	task.wait(failed > 0 and math.min(2 + failed, 15) or anyLinked and Config.SyncTime or 2)
end
